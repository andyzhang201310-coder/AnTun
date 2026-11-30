; ============================================================================
; 覆盖安装前收掉仍在运行的旧版本
;
; Tauri 模板自带的 CheckIfAppIsRunning 走 Restart Manager：旧版本以管理员身份
; 运行时，非提权的安装器关不掉它，静默安装会直接 Abort —— 控制台只留一句
; "Insufficient permissions to close AnTun, please close it and try again"，
; 装包也就停在半路。用户的要求是「检测到旧版在跑就直接结束它，继续装」。
;
; 做法：
;   1. taskkill /F /T 结束 antun.exe 及其子进程（mihomo / psiphon 由它拉起）；
;   2. 用 tasklist 复核是否真的没了。不能只看 taskkill 的退出码：
;      它对「部分失败 / 全部拒绝访问」返回 128，和「没找到进程」是同一个值。
;   3. 仍在运行说明旧版是提权运行的：把安装器自己用 runas 重开一次，由提权后的
;      实例完成结束与安装。这一轮带 /ANTUN_RETRY=1。
;      不能用 ShellExecuteW 的返回值判断成败 —— 实测它返回 ≤32 时子进程其实已经
;      起来了，外层会继续往下走到 CheckIfAppIsRunning 然后 Abort，装完了却报失败。
;      改成让提权实例在入口写一个标记文件，外层等标记出现再退出。
;   4. 进程已退出时等 $INSTDIR\antun.exe 不再被占用（WebView2 退出要几百毫秒），
;      否则后面的 File 覆盖会撞 sharing violation。
; 之后模板原有的 CheckIfAppIsRunning 就查不到进程，正常往下装。
; ============================================================================

!include "StrFunc.nsh"
!include "FileFunc.nsh"
!include "LogicLib.nsh"
${Using:StrFunc} StrStr

!define ANTUN_HOOK_TAG "$TEMP\antun-elevated-instance.flag"

!macro NSIS_HOOK_PREINSTALL
  Push $0
  Push $1
  Push $2

  ${GetOptions} $CMDLINE "/ANTUN_RETRY" $1
  ; GetOptions 把 /ANTUN_RETRY=1 拆成 "=1"，不是 "1"
  ${If} $1 == "=1"
    ; 自己就是提权后的那一轮：进门先留标记。
    ; 不能等「发现还有进程在跑」才写 —— 提权实例通常已经把旧进程杀掉了，
    ; 那时条件是 0，外层就会空等 60 秒超时才继续。
    FileOpen $0 "${ANTUN_HOOK_TAG}" w
    FileClose $0
  ${EndIf}

  nsExec::ExecToStack '"$SYSDIR\taskkill.exe" /F /T /IM antun.exe'
  Pop $0
  Pop $1
  DetailPrint "stop old AnTun instance: taskkill exit=$0"

  ; 进程表有滞后：应用正好在退出（或刚被 taskkill 掉）时 tasklist 还会列出来，
  ; 这时不该判成「杀不掉 → 提权」。先给它 2 秒自然收尾再下结论。
  StrCpy $2 0
  check_running:
    Call AntunOldAppRunning ; $R1 = 1 还在跑 / 0 已经没了
    ${If} $R1 == "0"
      Goto check_done
    ${EndIf}
    IntOp $2 $2 + 1
    ${If} $2 < 8
      Sleep 250
      Goto check_running
    ${EndIf}
  check_done:

  ${If} $R1 == "1"
    ${GetOptions} $CMDLINE "/ANTUN_RETRY" $1
    ; GetOptions 把 /ANTUN_RETRY=1 拆成 "=1"，不是 "1"
    ${If} $1 == "=1"
      ; 已经是管理员还杀不掉（对端以更高完整性运行），交给模板的检测去报错，别再递归
      DetailPrint "still running after elevation, leaving it to installer check"
    ${Else}
      ; 非提权实例：重新以管理员身份拉起自己
      Delete "${ANTUN_HOOK_TAG}"
      ${GetParameters} $0
      StrCpy $1 "$0 /ANTUN_RETRY=1"
      DetailPrint "old AnTun runs elevated, reopening installer as administrator"
      ExecShell "runas" "$EXEPATH" "$1" SW_SHOWNORMAL
      ; 等提权实例落地（UAC 需要人点，最多等 60 秒）
      StrCpy $2 0
      wait_elevated:
        Sleep 250
        IntOp $2 $2 + 1
        ${If} ${FileExists} "${ANTUN_HOOK_TAG}"
          DetailPrint "elevated instance started"
          ; 本轮不装、交给提权实例装，但对外要报成功：Quit 默认返回 2，
          ; 调用方（应用内更新的 helper、脚本）会误判成安装失败
          SetErrorLevel 0
          Quit
        ${EndIf}
        ${If} $2 < 240
          Goto wait_elevated
        ${EndIf}
        DetailPrint "elevated instance did not start in 60s"
    ${EndIf}
  ${Else}
    Call AntunWaitAppFileFree
  ${EndIf}

  Pop $2
  Pop $1
  Pop $0
!macroend

; 旧版本是否还在运行：$R1 = 1 / 0
; tasklist 在「没有匹配进程」时输出的是本地化提示，不含 antun.exe 这个 ASCII 串，
; 所以直接拿进程名当标记判断即可，不受系统语言影响。
; 注意：函数体在 hooks 被 include 时就展开，那时模板里的 ${MAINBINARYNAME}
; 还没定义，所以这里写死 antun.exe。
Function AntunOldAppRunning
  Push $0
  Push $1
  nsExec::ExecToStack '"$SYSDIR\tasklist.exe" /FI "IMAGENAME eq antun.exe" /NH'
  Pop $0
  Pop $1
  ${StrStr} $0 "$1" "antun.exe"
  ${If} $0 == ""
    StrCpy $R1 "0"
  ${Else}
    StrCpy $R1 "1"
  ${EndIf}
  Pop $1
  Pop $0
FunctionEnd

; 轮询等 $INSTDIR\antun.exe 可以被写入（最多 5 秒）
Function AntunWaitAppFileFree
  Push $0
  Push $1
  StrCpy $1 0
  loop:
    ClearErrors
    FileOpen $0 "$INSTDIR\antun.exe" a
    ${IfNot} ${Errors}
      FileClose $0
      Goto done
    ${EndIf}
    IntOp $1 $1 + 1
    ${If} $1 < 20
      Sleep 250
      Goto loop
    ${EndIf}
    DetailPrint "warning: $INSTDIR\antun.exe still locked after 5s"
  done:
  Pop $1
  Pop $0
FunctionEnd

; 装完清掉提权标记，避免下次覆盖安装误以为「提权实例已经起来了」而直接退出
!macro NSIS_HOOK_POSTINSTALL
  Delete "${ANTUN_HOOK_TAG}"
!macroend

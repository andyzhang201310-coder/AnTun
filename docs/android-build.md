# Android 版：构建与现状

> 对应分析稿：`docs/mobile-tv-feasibility.md`（体积/协议/许可的论证在那里，这里只记"怎么做"）。
> 最后更新：2026-11-29，里程碑 1（工程骨架）完成。

---

## 1. 已定的五条

| 项 | 决定 | 理由 |
|---|---|---|
| UI 路线 | **Kotlin 薄壳 + WebView 加载现有 `dist/`** | 功能一致由"同一份产物"保证，不靠两份代码对齐；壳不引 Compose，省 4~6 MiB |
| 最低版本 | **minSdk 26（Android 8.0）** | `color-mix` 需 Chromium 111+，系统 WebView 决定实际下限 |
| Psiphon | 首发不内置，按需下载 | 省 10 MiB 下载 / 30 MiB 安装，少一个 Go 运行时 |
| 许可证 | 整个 App **GPL-3.0** | Android 走 JNI 同进程加载 mihomo，衍生作品主张无法回避 |
| 分发 | 仅侧载，**arm64 + v7a 两个 APK**，手机与 TV 共用 | LEANBACK + LAUNCHER 双声明，一个包装两种设备 |

## 2. 工具链

已在本机装好（winget）：

| 组件 | 版本 | 用途 |
|---|---|---|
| Microsoft OpenJDK 17 | 17.0.21.1 | AGP 8.x 硬性要求；`java/` 下只有 1.8 时构建会直接失败 |
| Go | 1.27.4 | **只有编译 `libclash.so` 时需要**，壳层构建不需要 |
| Gradle | 8.13（工程自带 wrapper） | `android/gradlew` |
| Android SDK | platform android-36、build-tools 36.0.0 | `android/local.properties` 指向 `%LOCALAPPDATA%\Android\Sdk` |
| NDK | 27.1.12297006 | 编 `.so` 时需要 |
| AGP / Kotlin | 8.9.3 / 2.1.20 | |

## 3. 命令

```bash
npm run android:apk            # 前端构建 → 灌 assets → assembleDebug → 打印各 ABI 体积
npm run android:apk:release    # 同上，release（未配签名时产出 unsigned）
npm run android:assets         # 只重新灌 assets
npm run android:smoke          # 桥接层冒烟测试（无需设备）
```

`android/scripts/build-apk.mjs` 会把 `dist/` 拷进 `app/src/main/assets/www/`，
并在 `index.html` 里插入 `<script src="./antun-bridge.js">`——**必须早于 React bundle 执行**，
否则首帧读 `window.AnTunDesktop` 读到 undefined，会被误判成纯 Web 环境。

签名：在 `android/keystore.properties` 写下四项（`storeFile` / `storePassword` / `keyAlias` /
`keyPassword`）即自动启用；该文件与 `*.jks` 不入库。

`storeFile` 是相对 **app 模块目录** 解析的（`signingConfigs` 里的 `file()` 以 project 为基准），
密钥放在 `android/` 下就要写 `../antun-release.jks`。

当前使用的密钥（2026-11-29 生成，PKCS12 / RSA 4096 / SHA256withRSA / 有效 10950 天）：

```bash
"$JAVA_HOME/bin/keytool" -genkeypair -v -keystore android/antun-release.jks -alias antun \
  -keyalg RSA -keysize 4096 -sigalg SHA256withRSA -validity 10950 -storetype PKCS12 \
  -storepass <见 keystore.properties> -keypass <同 storepass> \
  -dname "CN=AnTun, OU=Android, O=AnTun, L=Beijing, ST=Beijing, C=CN"
```

**这把钥匙必须备份。** Android 只认「同签名 + 更高 versionCode」的覆盖安装，密钥一丢，
已装出去的包就再也升级不了，只能让用户卸载重装。`android/antun-release.jks` 与
`android/keystore.properties` 一起存到仓库外的地方。

签名结果自查：

```bash
"$ANDROID_SDK/build-tools/37.0.0/apksigner.bat" verify --print-certs -v \
  android/app/build/outputs/apk/release/app-arm64-v8a-release.apk
# 期望：Verified using v2 scheme: true；DN=CN=AnTun, ...；key size (bits): 4096
```

只签 v2 是够的：`minSdk = 26`，v2 从 API 24 起就被强制认可，v1（JAR）不再需要。

## 4. 代码结构

```
android/
├── app/src/main/java/com/antun/app/
│   ├── MainActivity.kt      WebView + WebViewAssetLoader + 返回键 + VPN 授权回执
│   ├── AnTunBridge.kt       @JavascriptInterface 单入口 call(method,args,cbId)
│   ├── NativeOps.kt         方法表：前端 AnTunDesktop 的每个方法落到哪里
│   ├── CoreController.kt    授权 → 起服务 → 等结果的编排（桥接线程阻塞等待）
│   ├── CoreVpnService.kt    VpnService：建 TUN、交 fd、启内核、验出口
│   ├── CoreConfig.kt        mihomo 配置渲染（口径对齐桌面 render_config）
│   ├── CoreRest.kt          内核 REST 客户端（/version /traffic /connections）
│   └── NativeCore.kt        libclash.so 的 JNI 面
├── core-go/                 Go 封装 + C 的 JNI 中间层（编 libclash.so）
├── bridge/antun-bridge.js   JS 侧：把原生伪装成 window.AnTunDesktop
├── scripts/                 灌 assets、打包、冒烟测试
└── app/src/test/            CoreConfig 渲染的 JVM 单测（含 YAML 落盘给 mihomo -t 校验）
```

**前端为什么只改两行**：桥接对象把自己伪装成 `window.AnTunDesktop`（`isDesktop` 是
"原生能力可用"的标志位，不是"跑在桌面上"），于是 `pages/*` 里所有
`AnTunDesktop?.isDesktop` 判断、以及 `DesktopAdapter` 的完整连接链路（出口校验、
6 秒健康检查、3 次容错）都能直接复用。改动仅：

1. `useEngine.ts`：UA 是 Android 时不把平台覆盖成 `windows`；
2. `adapters.ts`：有桥接就优先 `DesktopAdapter`（它比 `AndroidAdapter` 骨架完整）。

## 5. 内核：自己编，不照搬 CMFA

`android/core-go/` 是独立的 Go 模块，只做三件事：给内核设工作目录、把
`dialer.DefaultSocketHook` 接到 `VpnService.protect`、读配置启动。JNI 入口在
`shim.c`（C 写，因为 JNI 的 C 接口是一堆函数指针，Go 只能经 cgo 间接调用）。

**为什么不直接用 CMFA 的 `libclash.so` + `libbridge.so`**：它的 C 桥在 `JNI_OnLoad`
里硬编码了 `com/github/kr328/clash/core/bridge/{TunInterface,FetchCallback,
LogcatInterface,ClashException,Content}` 五个类，还依赖 `kotlinx/coroutines/
CompletableDeferred`。要复用它，就得在我们的包里重建这套 Kotlin 类型并保持签名一致，
升级 CMFA 就断。自己写 130 行 C 反而更稳。

```bash
node android/core-go/build.mjs              # 双 ABI
node android/core-go/build.mjs arm64-v8a    # 单 ABI
```

产物直接落到 `app/src/main/jniLibs/<abi>/libclash.so`（该文件已 gitignore，不进库）。

### 体积：比分析稿估的小 14 MiB

| 构建 | arm64 | 备注 |
|---|---|---|
| 全量（`with_gvisor`） | 69.65 MiB | 带了 tailscale / zerotier / easytier |
| **裁掉三者**（当前） | **47.57 MiB** | 只用 WARP + 订阅协议，这三个都用不上 |
| v7a（裁掉三者） | 45.25 MiB | |
| CMFA 官方 `libclash.so` | 60.77 MiB | 对照组 |

分析稿 §1.2 说"61 MB 是硬常量、没有可裁的余地"，这条**被实测推翻了**：
裁掉 `no_tailscale no_zerotier no_easytier` 后小 22 MiB，比 CMFA 还小 13 MiB。
`.so` 进 APK 压缩后 16.7 MB，release 整包 **16.26 MiB**。

## 6. 模拟器实测（MuMu 12 / Android 15）

环境：MuMu 12，Android 15（SDK 35），主机 ABI `x86_64`，带 `arm64-v8a` 转译层。

### 6.1 打通的链路

下面每一条都有日志或截图证据，不是"应该能跑"：

| 环节 | 证据 |
|---|---|
| 安装 arm64 包 | `Success: streamed 38910893 bytes`（转译层可直接跑 arm64） |
| WebView 加载 `dist/` | 首页/模式/日志页正常渲染，底部 8 项导航可用 |
| 平台判定 | 日志页首行 `平台: android · AnTun Core` |
| `VpnService.prepare()` | 系统弹 `com.android.vpndialogs.ConfirmDialog` |
| TUN 建立 | `Established by com.antun.app.debug on tun0`，`VpnService` 网络 `UnderlyingNetworks: [100]` |
| 内核同进程启动 | `starting core: api=9090 fd=202 mtu=1280` → `REST ready after 31ms` |
| mihomo 接管 TUN | `[TUN] Tun adapter listening at: tun0(fd=202)([198.18.0.1/30]) ... ip stack: gVisor` |
| 流量进规则 | `[TCP] 172.16.0.2:51554 --> www.cloudflare.com:443 match Match using PROXY[WARP]` |
| socket 保护 | `[protect] #2 fd=214 udp4 -> 162.159.192.4:2408 ok=1` |

### 6.2 模拟器上暴露并修掉的 6 个真 bug

**① 平台被误判成 WINDOWS**（`src/App.tsx:55`）
`usePlatformDetect` 在根部见到 `AnTunDesktop.isDesktop` 就把平台锁成 `windows`。
安卓桥接对象为了复用 `SettingsPage` 等 18 处 `isDesktop` 判断，同样暴露了这个标志位，
于是"有原生能力"被误读成"是桌面"。修法与 `useEngine.ts` 同一条：排除 Android UA。
**上一轮只改了 `useEngine.ts`，漏了 `App.tsx` 这份**，所以第一版 UI 显示 `平台: WINDOWS`。

**② REST 控制口永远不监听**（`android/core-go/core.go`）
原来只调 `executor.ParseWithPath` + `executor.ApplyConfig`。但 REST 服务器
（`external-controller`）是在 **`hub` 层**的 `applyRoute` 里创建的，`executor.ApplyConfig`
只管规则/DNS/TUN。后果很隐蔽：内核在跑、TUN 起来了、日志也有，但 9090 永远不监听，
表现为"内核已启动但 REST 未就绪"。改成 `hub.ApplyConfig(cfg)` 后 `REST ready after 57ms`。

**③ TUN 栈起不来：`build android rules` 读不到包列表**
`sing_tun` 在 `GOOS=android` 下会无条件读 `/data/system/packages.xml` 生成按应用分流规则，
普通 App 没这个权限：

```
Start TUN listening error: build android rules: read packages list:
open /data/system/packages.xml: permission denied
```

mihomo 官方给第三方嵌入留了 `cmfa` 构建标签（`server_android.go` 的约束是
`android && !cmfa`），带上它就走 `server_notandroid.go` 的 `buildAndroidRules` 空实现。
**代价：失去按应用分流**（`include-package`），安卓版本也没做这块。
`cmfa` 还会关掉进程匹配与 loopback 检测、把 route 设成 embed 模式，都符合预期。

**④ 进程 SIGABRT 且查不到原因**
Go 的 panic / fatal error 走 fd 2，而 App 进程的 stderr 是 `/dev/null`，
进程被 signal 6 打死时日志里一个字都没有。现在 `antunSetLog` 里用
`unix.Dup2(fd, 1)` / `unix.Dup2(fd, 2)` 把内核的 stdout/stderr 一并重定向到
`files/antun/core.log`（arm64 没有 `dup2` 系统调用，必须走 `x/sys/unix`，它内部转 `dup3`）。

**⑤ 改一次内核，debug 包从 19 MiB 涨到 37 MiB**
`libclash.so` 有 48 MiB，AGP 的增量打包会往**既有 APK 文件**上续写，旧数据不回收。
`unzip -v` 统计压缩后只有 19.3 MB、`.so` 也只登记了一份，但文件是 38.9 MB ——
多出来的约 19 MB 是死数据。`build-apk.mjs` 现在会在打包前先删掉上一次的 APK
（只删 `.apk` 单文件，不做目录递归），实测恢复到 19.35 MiB。

**⑥ TUN 的 fd 被 double-close，fdsan 直接 abort 进程**（最隐蔽的一个）

```
F libc  : fdsan: attempted to close file descriptor 207,
          expected to be unowned, actually owned by ParcelFileDescriptor
```

`Builder.establish()` 返回的 `ParcelFileDescriptor` 在 fdsan 眼里是 fd 的所有者；
而 mihomo 的 `sing_tun` 用 `os.NewFile(fd)` 接管后会在这条隧道关闭时 `close(fd)`。
一方"所有权在手却没关"，另一方"没所有权却关"，fdsan 认定越权关闭并 abort。
症状极其误导：连接过程中进程无声消失（signal 6），日志里没有 panic、没有 Java 异常。

修法：`val fd = pfd.detachFd()` —— 交给内核之前先放弃所有权，Kotlin 全程不再 close；
只有内核启动失败（它还没接管）时才用 `ParcelFileDescriptor.adoptFd(fd).close()` 收回。
`stopCore()` 也去掉了原来的 `tun?.close()`，顺序是先 `NativeCore.stop()` 让内核关。

顺带修了一个同源的隐患：连接失败时原来只上报错误，**TUN 会留在原地**，
内核虽在跑但隧道不通，整机流量等于被吃进黑洞。现在失败路径会 `stopCore()` 收回。

### 6.3 WARP 凭证：从"手工推文件"改成端上自动注册

第一版安卓端只实现了 `loadCredential` 读文件，没有注册逻辑，装上就卡在
「尚未配置 WARP 凭证」。桌面侧 `src-tauri/src/credential.rs` 是有的，这里照搬：

- `android/core-go/warp_register.go` 用 Go 做注册（`crypto/ecdh` 生成 X25519 密钥，
  私钥不出设备，只把公钥交给 `api.cloudflareclient.com/v0a2158/reg`）；
- JNI 暴露 `NativeCore.registerWarp(path)`，`NativeOps` 在 `loadCredential`
  发现文件不存在时自动调用一次，结果落成 `files/antun/credential.json`；
- 注册走 HTTPS（TCP），**不依赖 UDP**，所以在模拟器上也能验证。

实测（MuMu）：删掉凭证后点连接，`credential.json` 被自动创建，字段齐全：

```json
{ "privateKey": "yFnydmS…", "peerPublicKey": "bmXOC+F1…",
  "addressV4": "172.16.0.2", "addressV6": "2606:4700:110:88b0:…",
  "endpointHost": "162.159.192.4", "endpointPort": 2408, "source": "auto" }
```

密钥每次都是新的（与手工推的那份不同），符合"每台设备一把独享身份"的设计。

### 6.4 隧道打通（以及一个我差点误判的中间结论）

链路全通之后，出口探测仍报 `context deadline exceeded`，进程还会在约 20 秒时被杀掉。
当时先测了模拟器的网络能力：

| 检查 | 结果 |
|---|---|
| 模拟器 → 宿主机 TCP 回显 | 收到 `TCPPONG` |
| 模拟器 → 宿主机 UDP 回显 | 无响应 |
| 模拟器 DNS（`nslookup 8.8.8.8`） | 正常解析 |

据此我一度判断"MuMu 的用户态 NAT 不转发普通 UDP，WireGuard 物理上不可能连通"。
**这个结论是错的**，纠正过程写在下面，避免后来的人再踩同一个坑。

真正的原因是 **fd 所有权**（§6.2 ⑥）：内核 `os.NewFile(fd)` 接管 TUN 后会在关闭时
`close(fd)`，而此时 `ParcelFileDescriptor` 仍宣称拥有这个 fd，fdsan 判定越权关闭并
**abort 整个进程**。崩在握手完成前后（转译层下首次握手要 5~6 秒），于是表现成
"连不上 + 进程莫名消失"，很容易被误读成网络不通。

改成 `pfd.detachFd()` 把所有权交给内核、Kotlin 不再 close 之后，第一次连接就成功：

```
INFO auto select endpoint -> 162.159.192.1:2408
INFO connected: exit=104.28.243.42 colo=LAX 5886ms
```

首页显示 `已连接`、出口 IP `104.28.243.42`、机房 `LAX`；内核日志里能看到模拟器
上真实应用的流量全部经 WARP 转发（`m.youtube.com:443`、`googlevideo.com:443`、
QUIC 的 `[UDP] ... --> 192.178.40.6:443`），`ping 8.8.8.8` 经隧道正常。

那"UDP 回显无响应"怎么解释？大概率是宿主机 Windows 防火墙拦了入站 UDP
（TCP 那条能通，是因为监听时已经放行过）。**用"能不能收到自己发的包"去推断
"设备是否支持 UDP"，在这个环境里得不出正确结论** —— 更可靠的判据是看内核日志里
真实流量有没有走通。

已知小问题：首页"国家/机房"显示 `中国 · LAX`，`colo` 对但国家判成了中国。
geoip 库把 Cloudflare 这批 anycast 地址归到了 CN，属于展示层问题，不影响连接。

## 6.5 第一轮用户反馈的 7 个问题（2026-11-29）

反馈全部来自 Android 侧，桌面端行为一个字没动（前端只做「两端结果相同」的等价改动）。

| # | 现象 | 根因 | 修法 |
|---|---|---|---|
| 1 | 协议下拉里 GOOL / MASQUE 标"可用"，点了才报错 | 协议表是两端共用的常量 | `PROTOCOLS` 按 UA 裁剪，Android 只留 WireGuard / AWG；节点页筛选同源；历史设置里存着的 masque 在启动时收敛成 AWG |
| 2 | 已连接状态点断开，界面回到未连接但**系统 VPN 图标不消失、整机断网** | `executor.Shutdown()` 若没关掉 TUN，Kotlin 已 `detachFd` 无法再关，fd 泄漏 → tun0 常驻 | Go 侧登记 TUN fd（`antunSetTunFd`），`antunStop` 用 `Fstat` 比对设备号后兜底 `close`；`coreStop` 顺带 `route.ReCreateServer(&route.Config{})` 关掉 9090 |
| 3 | 国旗图片全部空白 | `flagSrc` 返回 `/flags/xx.svg`，Android 的 WebView 从 `/assets/www/index.html` 载入，根路径没被 asset loader 接管 → 404 | 改相对路径 + `new URL(rel, document.baseURI)`；TW/HK/MO 一律给 `cn.svg` 与「中国台湾 / 中国香港 / 中国澳门」（原有规则，这次终于显示出来了） |
| 4 | 设备数 0 却有 3 条连接；应用列全空、目标列也空 | Android 的 `coreConnections` 直接把内核原始 JSON 丢给前端，缺 Rust 那层 `metadata → ConnEntry` 映射 | 在 `CoreRest.connections` 里按 Rust 口径压平（host/sniffHost/destinationIP、rule(rulePayload)、chains、upload/download）并按流量排序 |
| 5 | 实时延迟 / 实时速率没有波形 | `/traffic` 是**流式**接口（每秒写一行、连接不关），Kotlin 用 `readText()` 必然超时 → 速率恒 0；单线程桥接又被 6 秒的出口探测堵住 | 只读首行 + 3.5 秒超时，累计量同源；桥接线程池从 1 条改 4 条 |
| 6 | 导入订阅长时间识别不到节点 | `subscriptionFetch` 直接 `BridgeUnsupported`，且调用排在被堵死的单线程队列后面 | 原生 `NativeHttp.getText`（无 CORS、跟随跳转、UA 兜底）+ 前端 `src/engine/subscription.ts` 解析（与 Rust 同口径，支持 Clash YAML / base64 / ss/vm/trojan/vless/socks/http）；`nodeTestDelay` 用 TCP 握手时延给出真实可达性，测速按钮不再空转 |
| 7 | 设置页 WARP 账户显示「未配置 / 内置共享」 | `loadCredential`（会触发自动注册）与 `credentialInfo` 并发发出，后者先返回；Android 也没有"内置共享凭证"这回事 | 两个调用改成串行；文案/徽章按平台分叉（未注册）、注册失败原因回显；内核更新与捕获模式按 Android 语义锁定 |

顺带修掉的同源问题：

- `START_STICKY` + 空 intent 会让服务在没有任何连接参数时被系统重启，现在直接 `stopSelf()`。
- `ACTION_STOP` 改为在工作线程执行内核收尾，避免主线程 ANR（用户看到的就是"点了没反应"）。
- Psiphon 开关在 Android 上不再被静默忽略：`CoreConfig` 明确报错（APK 里没有 psiphon 可执行文件）。
- 订阅节点出口终于能用了：`CoreConfig` 按桌面 `render_config` 的口径渲染 `SUB-NODE`
  与 `dialer-proxy`，三种组合（节点作 WARP 前置 / 节点直接出口 / 节点经 WARP 承载）
  都过了 `mihomo.exe -t -f`。

**Android 拿不到「哪个应用」**：内核以 VpnService 的 fd 收包，`uid`/进程名要靠
`/proc/net` 或 netlink，非 root 一律看不到（`cmfa` 标签下 mihomo 自己也不填 uid）。
所以连接明细在 Android 上隐藏「应用」列，按目标域名归并，卡片标题改成「连接目标」——
数字和行数才不会自相矛盾。要按应用分流/归属只能上 root 或 Shizuku。

## 6.6 第二轮反馈：Psiphon / TUN 置灰 / TV / 后台 / 覆盖安装（2026-11-29）

| 项 | 现象 | 根因 | 修法 | 验证 |
|---|---|---|---|---|
| Psiphon 出口 | 未装核心时开关照样能打开，连一次失败一次 | `CoreConfig` 对 `psiphon=true` 直接抛 `Unsupported`，前端没拦 | 首页探一次 `coreUpdateStatus().psiphon.installed`；为 false 时开关仍可点，但只弹原生 Toast + 行内提示，**不改设置**；`retryWithPsiphon` 同样拦截 | 点开关 → Toast「Psiphon 核心未安装：请先在「设置 → 内核更新」安装…」+ 开关下方橙字提示，设置值不变 |
| TUN 全局模式 | 安卓上开关显示「关」，流量其实全量走隧道 | `captureMode` 默认 `proxy`，而 Android 只有 VpnService 一条路 | `useEngine` 启动时在安卓把 `captureMode` 收敛为 `tun`；开关 `disabled` + 文案说明「Android 由系统 VPN 服务全量接管…固定开启」 | 置灰、滑块在右（=开启）、说明文字正确 |
| 隧道后台常驻 | 切到桌面后不确定会不会被系统回收 | `CoreVpnService` 没有 `startForeground`，只是个普通服务 | 加 `antun_vpn` 通知渠道 + `startForeground(1001)`（`specialUse` 类型），通知带出口 IP 与「断开」按钮；停止时 `stopForeground(REMOVE)`；Android 13+ 申请 `POST_NOTIFICATIONS` | 连接后退到桌面 30 秒：`pid` 不变、`isForeground=true foregroundId=1001`、`tun0` 仍在、`ping 1.1.1.1` 3/3 通（216ms）；断开后通知与 tun0 同时消失 |
| 遥控器操作 | D-pad 完全点不动，只能看不能操作 | WebView 不做空间导航，焦点不会移动；`__antunBack` 前端根本没定义，返回=杀进程 | 新增 `src/lib/tvnav.ts`：几何最近邻（主方向距离 + 2.2×垂直偏移）移动焦点环、`scrollIntoView` 居中、Enter 激活、文本框左右键不抢；`App.tsx` 补 `__antunBack`（关弹层 → 回首页 → 才交还原生退出） | `input keyevent 20/22/23` 逐格移动焦点环、Enter 成功切到收藏页；子页按返回回首页且进程存活，首页再按返回才退出 |
| TV 打包 | 是否需要单独出包 | 清单里已声明 Leanback 入口、banner、`touchscreen required=false` | 不需要单独打包，同一个 APK 手机/盒子通用；TV 判定（`UiModeManager` + `LEANBACK`/`TELEVISION` feature）只用来给 UA 追加 `AnTunTV`，前端据此开焦点环与首屏自动聚焦 | 清单与资源已在包内（`aapt dump badging` 可见 leanback） |

TV 端的真实风险不是打包，而是**盒子自带的 WebView 版本**：前端依赖 Chromium 111+
（`color-mix` 4 处，只用于装饰性背景/描边，降级后不丢功能）。老盒子（Chromium 90 以下）
可能出现背景色缺失、`grid` 间距异常。要稳妥，先在目标盒子上跑一次再发。

## 6.7 第三轮：一键测速出真实速度（2026-11-29）

**问题**：模式页一键测速只有延迟，速度列恒为空。原实现（`NodeTester.kt`）只对
`server:port` 做 TCP 握手，注释里写着「Android 不做速度测试，如实返回 0」。

**方案**：临时起一个「测速专用内核」，每个节点挂一个本地 http 入口，靠它真实下载。

```
测速配置（写到 files/antun/node-test/config.yaml）
  proxies:   每个节点一段，name 改成 N{i}
  listeners: 每节点一个 —— type: http / listen: 127.0.0.1 / port: 随机 / proxy: "N{i}"
  rules:     MATCH,DIRECT（listener 已绑定出站，规则只兜底）
```

然后 `NativeCore.start(测速配置)`（配置里没有 `tun` 段，所以不建 TUN），
测速线程用 `HttpURLConnection` + `Proxy(HTTP, 127.0.0.1:port)` 下载测速文件，
按 `bytes / 耗时` 算 `speed`（bytes/s，与桌面 `curl %{speed_download}` 同口径）。

| 坑 | 现象 | 根因 | 修法 |
|---|---|---|---|
| 内核库没加载 | `start()` 直接返回 false，提示「测速内核未能启动」 | `NativeCore.available` 是懒加载，只调 external 方法会抛 `UnsatisfiedLinkError`，异常被 `runCatching` 吞掉 | `startCore()` 先访问 `NativeCore.available` 触发 `loadLibrary`；`runCatching` 加 `onFailure { Log.w }`，不再静默 |
| 端口不释放 | 测速结束后 76 个本地端口仍挂着 | `executor.Shutdown()` 里的 `listener.Cleanup()` 只关 TUN，配置里的 `listeners:` 走 `PatchInboundListeners`，没人清空 | `android/core-go/core.go` 的 `antunStop` 补 `listener.PatchInboundListeners(nil, tunnel.Tunnel, true)`；同一处也修掉了「混合端口 7890 断开后不释放」的老问题 |
| 改了内核没生效 | 改完 `core.go` 重打 APK，行为不变 | `scripts/build-apk.mjs` **只做**前端构建 + gradle，不含 Go 编译 | 改内核后要先 `node android/core-go/build.mjs`，再 `node android/scripts/build-apk.mjs release` |
| 延迟被抹掉 | 速度阶段失败后，原本测好的延迟变成「—」 | 速度阶段返回 `delay=-1`，`mergeNodeStats` 里 `hasSpeed=false` 时会把 `delay` 写成 -1 | 前端合并前把已有延迟补回（`prevStats[id].delay`）；Android 侧额外回 `spTried=true`，让「测过但为 0」显示「—」而不是「···」 |
| 进度条假死 | 速度阶段进度一直停在 76/76 | 前端把速度阶段进度也算进延迟总数（`Math.min(...)=total`） | 速度阶段单独计数，`setProgress({done, total: list.length})` |

**并发与耗时**：4 路并发（与原生 `speedPool` 一致）、单节点采样 6 秒、测速源 2 个
（hetzner → Cloudflare，失败换下一个）。76 节点从点击到「测速完成」约 3 分钟；
少于 3 个源是为了让「隧道通但域名被拦」的节点 8 秒内放弃，而不是 12 秒。

**已连接时拦截**：测速要替换内核配置，已连接时做这件事等于直接断线。
`ModesPage` 在 Android 上检测 `conn.connected || conn.connecting`，命中就只弹提示、
不启动测速内核；`NodeTester.stop()` 也会检查 `CoreVpnService.isRunning`，
避免测速收尾时把用户刚建立的连接停掉。

**实测（MuMu / Android 15 / 76 节点订阅）**

```
测速中     127.0.0.1 监听 100 个（76 listener + REST 等）
测速完成   127.0.0.1 监听 0    ← 端口全部回收
速度样本   3.55 MB/s、6.53 MB/s、358.5 KB/s、307.1 KB/s…
失败节点   显示「—」（不再是「···」），延迟保留
已连接点测速 → 红字「测速会临时重启内核：请先断开当前连接，再点测速」，内核未启动
```

## 6.8 第四轮：停止测速误报 / 港澳台文案 / TV 大屏（2026-11-29）

| 反馈 | 根因 | 处理 |
|---|---|---|
| 桌面端点「停止测速」，界面红字报「测速失败：测速会话未启动」 | `node_test_stop` 先把会话 `take` 走、杀核心；在途的延迟 REST / 速度 curl 必然失败，前端 `catch` 无差别当成失败 | 前端 `catch` 先看 `abortRef`：用户主动停止一律回「已停止测速」；Rust 的 `node_test_delay` / `node_test_speed` 在会话已收走时回 `Ok(空)` 而不是 `Err`；点停止立刻回一句「正在停止测速…」，不再让按钮看起来没响应 |
| 台湾 / 香港 / 澳门 的出口 IP 希望统一写成「中国台湾 / 中国香港 / 中国澳门」 | 上游字段不统一：mihomo 与 ip-api 的 `countryCode` 是 `TW`，而 WARP 探测、部分诊断接口回的是英文国名 `Taiwan`；`regionName()` 只认 2 字母代码，英文名会原样落到界面上 | 新增 `countryCodeOf()`（代码 / 中英文全称 / 常见写法 → 代码），`regionName()` 与 `<Flag>` 都在入口归一化；WARP 探测改存 `countryCode`；设置页网络诊断的出口与 DNS 归属也走同一层。结果：`TW→中国台湾`、`HK→中国香港`、`MO→中国澳门`（英文 `Taiwan, China` / `Hong Kong, China` / `Macao, China`），国旗统一五星红旗 |
| TV 端是否自动适配屏幕 | `viewport=device-width` + WebView 按电视面板密度铺满，宽度断点 1180 / 1600 自动切布局，无需手动缩放；但 1080p 电视的 CSS 视口常是 1280~1920，桌面 13~15px 在 3 米外偏小 | 新增 `html.tv` 独立一档放大：正文 / 列表 15~17px、按钮 16~18px、统计值 24~27px、侧栏 288px、内容区 34/52px 内缩（兼顾电视 overscan）；桌面与手机完全不受影响 |

顺手修掉一个老问题：`@media (min-width:1600px)` 里字号写在 `.node-row` 上，
而文本在 `.node-row .cell`（12.5px），继承被覆盖，所以 TV 大屏的节点行从未真正放大过。

验证：

```text
regionName 用例   TW/HK/MO → 中国台湾/中国香港/中国澳门；Taiwan/Hong Kong/Macau → 同上；Japan → JP
停止测速         点停止后无红字，提示「已停止测速」；IPC 不再抛「测速会话未启动」
TV 适配          1920×1080 视口下 html.tv 生效；断点逻辑与桌面共用同一套 CSS
```

### 6.8 1.9.0：白屏兜底、老 WebView、扫码权限、导航滑动、应用内更新

| 反馈 | 根因 | 处理 |
|---|---|---|
| Windows 安装 1.8.9 后白屏 | 干净用户目录能正常渲染，说明不是打包丢资源；老存档里 `settings: null` / `subNodes: null` / `rules` 不是数组时，`merge` 直接展开会让页面在渲染期抛错。另外 CSP 把 Tauri 的 `ipc.localhost` 挡在 `connect-src` 外 | `store` 的 `merge` 对 settings / 各类数组 / 对象逐项做类型兜底；`public/boot-guard.js` 在 bundle 前同步启动，5 秒后根节点仍空就画诊断卡（错误文本 + 重载 + 重置本地设置）；新增 `ErrorBoundary`；CSP 放行 `http://ipc.localhost ipc:` |
| Sony BRAVIA 电视（Android 9 / WebView Chromium 66 / armeabi-v7a）装 1.8.9 白屏 | 日志 `TypeError: e.flatMap is not a function`。React 包启动时就用到 `Array.flatMap`（Chromium 69+），Vite 只降级语法不补 API | 新增 `public/polyfills.js`（ES5 特性检测，补 flat/flatMap/at/fromEntries/hasOwn/replaceAll/findLast/Promise.allSettled/globalThis 等），在 bundle 前同步执行；现代内核上全是空操作 |
| 1080p 电视上布局仍像手机 | 面板 density 320 → `device-width` 只有 960 CSS px，侧栏挤掉四分之一宽 | TV UA 下把 viewport 锁成 `width=1920`（4K 同为 1920 逻辑宽），`html.tv` 字号整体再放大：正文/列表 21px、按钮 21px、统计值 34px、侧栏 300px、内容区 64px 内缩 |
| 真机扫码点开后无法跳权限设置 | Manifest 没有 `CAMERA`；`WebChromeClient` 没接 `onPermissionRequest`，`getUserMedia` 直接 `NotAllowedError`；前端拒绝态只有「重试」 | Manifest 补 `CAMERA` + `camera required=false`；`onPermissionRequest` 接住 VIDEO_CAPTURE → `requestPermissions` → 回执 `grant/deny`；弹层识别 `NotAllowedError` 后显示「打开系统设置」，桥接 `openAppSettings` 跳 `ACTION_APPLICATION_DETAILS_SETTINGS` |
| 窄屏手机底部菜单显示不全 | 8 个入口 × `minWidth:52` + `space-around` 在 360dp 下溢出 | 改为 `flex: 1 0 60px` + `overflow-x:auto`（隐藏滚动条），切页时把选中项平滑滚回视野 |
| 安卓版无法应用内更新 | 旧版把 `appUpdateCheck/appUpdateInstall` 直接抛 `BridgeUnsupported` | 新增 `AppUpdate.kt`：按 ABI 选 APK、GitHub API 取 release assets、校验 `digest`、下载到 `cache/updates`、FileProvider + 系统安装器；前端「关于」页识别 Android 后打开入口 |

**更新源为什么改成 GitHub API**：2026-11-29 在 MuMu 实测 `github.com` 能 ping 通但 443 TCP 超时，
而 `api.github.com`、`objects.githubusercontent.com` 可达。`releases/latest/download/update.json`
走的是 `github.com`，会卡到 15 秒超时。现在 `check()` 直接读
`https://api.github.com/repos/andyzhang201310-coder/AnTun/releases/latest`，
从 assets 里按 `AnTun_<版本>_<ABI>.apk` 精确匹配；`install()` 用
`/releases/assets/{id}` + `Accept: application/octet-stream` 下载，302 到 objects 域名。
API 自带的 `digest: sha256:...` 直接用于校验，不用再维护第二份清单。
桌面端仍走 `update.json`，两边互不影响。

**1.9.18 起改为「清单验签」**：API 的 digest 只证明「文件与 GitHub 记录一致」，挡不住
「谁改了 Release 谁就能发安装包」。现在 Release 必须同时上传 `update.json` 与
`update.json.sig`，安卓端通过 asset 通道取这两个文件，用内置公钥验 ECDSA P-256 签名，
版本号 / 包名 / SHA256 一律取自签名清单，API 的 digest 只作交叉核对。
缺签名、签名无效、版本与 tag 不符、ABI 缺失——任一条都直接报错，不降级放行。
发版多一步签名，命令见 `docs/security-hardening.md` 第 5.3 节。

验证（Sony BRAVIA_ATV3_4K_CN / Android 9 / WebView 66 / 1920×1080 density 320，
以及 MuMu / Android 15 / 360dp 与 600dp 两档）：

```text
TV 1.9.0            首页正常渲染；logcat -t 250 无 flatMap / TypeError；公告关闭后侧栏 + 圆环 + 卡片完整
TV 遥控器           DPAD_DOWN + ENTER 从「首页」切到「模式」，焦点蓝框落在「模式」上
桌面畸形存档        注入 settings:null / subNodes:null / rules:{} / nodeStats:'bad' 后重载，
                    #root 282 个节点，诊断卡 false，异常 []
桌面缺 JS           删除 dist/assets/*.js 后打开，出现「界面没有加载出来 + 原因 + 重置本地设置」卡片
窄屏底部导航        360dp 初始显示 6 项；横滑后出现「日志」「关于」，点击可切页
扫码权限            点「扫码同步」弹系统相机授权框；选「不允许」后弹层显示权限说明 +
                    「打开系统设置」；点击后进入 AnTun 应用权限页，相机列在「不允许」
更新检查            1.9.0 上自动/手动检查均成功，显示当前版本 1.9.0、最新 1.8.9 与 Release 说明，
                    不再出现「更新失败：timeout」
API 资产下载        /releases/assets/807803223 + octet-stream 下载 17 MB，
                    SHA256 5e4ee6e6… 与 API digest 一致
```

注意：下载 → 系统安装器这一段在 1.9.0 上无法端到端触发（当前就是最新版，按钮禁用），
要等下一个版本发布后由 1.9.0 用户实际点一次才算完整验证。校验字段与下载链路已单独验证。

构建侧顺手修了一个坑：`prepare-assets.mjs` 原来会逐文件清空 `assets/www/`，
受管控环境里批量删除被拦，中途失败反而把目录删掉，后续 `cpSync` 报 ENOENT。
现在只覆盖不清理，旧 hash 文件留在包里但 `index.html` 只引用当前产物。

## 7. 当前状态

已完成并实测：

- **隧道在模拟器上真实连通**：TUN 建立 → 内核接管 → WARP 握手 → 出口 IP
  `104.28.243.42`（LAX），应用流量经隧道转发，`ping` 与 QUIC 均正常。
- **订阅节点出口实测可用**：导入 76 节点（`lnmxb1w7.pages.dev` 那条）→ 测速 66/76 可达 →
  选 VLESS 节点连上，`/connections` 里 `chains: ["SUB-NODE","PROXY"]`，
  20 MB 真实流量经节点出去，出口 `66.253.43.133`（IAD）。
- **断开是确定性的**：点圆环后 `tun0` 消失、9090 关闭、日志出现 `Mihomo shutting down`。
- 内核自编译双 ABI 通过，10 个 JNI 符号（`Java_com_antun_app_NativeCore_*`）全部导出，二进制已 strip。
- 配置渲染通过 **mihomo v1.19.34 的真实校验**（`mihomo.exe -t -f` 报 test is successful），
  包括 `tun.file-descriptor` / `stack: gvisor` / `auto-route: false` 与三种订阅出口组合。
  渲染结果由 `CoreConfigTest` 落盘，`./gradlew :app:testDebugUnitTest` 可复跑。
- 桥接层 Promise 协议、`unsupported` 错误标志、并发不串号：`npm run android:smoke` 全绿。
- 模拟器实测：安装、UI、平台判定、VPN 授权、TUN 建立、内核启动、REST、规则命中、
  socket 保护、订阅导入、节点测速（延迟 + 真实下载速度）、波形图 —— 全部有日志/截图证据（见 §6.1、§6.5、§6.7）。
- **一键测速出真实速度**：临时测速内核 + 每节点一个本地 http 入口，76 节点约 3 分钟跑完，
  速度样本 3.55 / 6.53 MB/s，失败项显示 `—`；测速结束 `127.0.0.1` 监听归零（§6.7）。
- **release 已签名可侧载**：`assembleRelease` 走 `keystore.properties` 自动签名，
  apksigner 校验 v2 = true、DN `CN=AnTun, OU=Android, ...`、RSA 4096。同包在模拟器上
  装起来跑过：首页渲染正常、协议项显示 AWG、设置页 `已配置 / 本机独享`、内核更新按钮置灰、
  捕获模式锁定 `VPN / TUN`。R8 混淆后 JNI 仍可用（`NativeCore` 整类 keep，`AnTunBridge` 成员 keep）。
  体积：arm64 16.60 MiB / v7a 17.20 MiB。
- **可覆盖安装**：同签名 + 同 versionCode 用 `adb install -r` 直接升级，`lastUpdateTime` 更新、
  设置与凭证不丢；`debug` 包因为 `applicationIdSuffix=.debug` 与正式包不同名，可以并存对照。
- **隧道在后台常驻**：前台服务 + 常驻通知，退到桌面后 `ping` 仍从隧道走（见 §6.6）。
- **遥控器可用**：D-pad 移动焦点、Enter 激活、返回键逐级回退（见 §6.6）。

未完成：

- **真机（arm64 / v7a 实机）尚未验证**：目前只在 MuMu 的 x86_64 转译环境跑通，
  真机的首次握手耗时、内存占用、后台保活都还没测。
- **电视盒子已在 Sony BRAVIA_ATV3_4K_CN 上实测**：Android 9 / WebView 66 / v7a 包，
  首页渲染与 D-pad 切页均通过（见 §6.8）。其他品牌盒子、4K 面板与"开机自启进 TV 桌面"
  还没逐型号验证。
- GOOL、MASQUE 系列未移植（Android 只有 WireGuard / AWG 两条建链路径），
  UI 已隐藏，`CoreConfig` 仍会明确抛 `Unsupported` 兜底。
- 网络诊断（`netDiagnose`）、广告清单、应用图标仍是 `BridgeUnsupported`。
  节点测速的两阶段口径不一致：延迟是 TCP 握手（比经节点往返少 30~60ms，排序仍正确），
  速度是经节点真实下载（§6.7）。
- 局域网同步已接入（`LanSync.kt`），不再是 `BridgeUnsupported`：安卓既能当发送端
  （`GET /p/<token>/antun-backup.json` 给别的设备拉）也能当接收端（`POST /r/<token>` 收别人的推送）。
  电视没有摄像头，「扫描二维码」入口在 TV 上隐藏，只留「生成二维码」等对方推/拉。
- Psiphon 在 Android 上未内置：开关点了只提示先安装（见 §6.6）。要真正支持，
  得把 psiphon-tunnel-core 编进 `libclash.so` 或作为独立可执行文件随包，工作量另算。
- 测速要独占内核：Android 只有一个嵌入内核，已连接时点测速会提示先断开（§6.7），
  不像桌面能另起一个 mihomo 进程。
- 按应用分流（`include-package`）因 `cmfa` 标签不可用，需要时得自己在 Java 侧解析包列表再传给内核。
- 首页"国家/机房"的国家判定不准（`中国 · LAX`），geoip 库把 Cloudflare anycast 归到了 CN。

## 8. 下一个里程碑

1. 真机上跑一次：重点看首次握手耗时与稳定性，以及锁屏后内核是否被系统回收
   （需要前台服务 + 保活策略时再补）。
2. 实测 v7a + 1 GB RAM 盒子的内存 / 首连耗时：gVisor 栈扛不住就重定老设备策略。
3. 补 `probeEndpoints`：现在首页"扫描端点"回退到无延迟的基础列表（`nodeTest*` 已能用）。
4. 补网络诊断（`netDiagnose`），或者把入口在 Android 上直接隐藏。局域网同步已接入，见上文。


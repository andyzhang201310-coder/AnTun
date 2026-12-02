# 控制面与凭据加固（1.9.16）

本文记录一次针对「VPN 访问是否做了数据加密」的审计结论与随后的修复。
审计口径只认代码事实，不把「传输加密」等同于「数据加密」。

## 1. 审计结论（修复前）

| 层 | 实际状态 |
|---|---|
| 隧道传输 | 由协议决定：VLESS+REALITY/TLS、Trojan、Hysteria2、TUIC、WireGuard 均加密；VMess/SS 有载荷加密但无 TLS；**裸 VLESS/VMess 且 `security=none` 时载荷不加密** |
| 本地配置 | 明文：桌面 `%APPDATA%\com.antun.client\config.yaml`、安卓 `filesDir/antun/config.yaml`，含节点 UUID/密码/REALITY 公钥，连接后长期保留 |
| 本地凭据 | 明文 JSON：`warp-credential.json` / `credential.json`，WireGuard 私钥未加密 |
| 前端存储 | localStorage 明文保存订阅 URL、完整分享链接（含 UUID）、收藏节点 |
| 控制面 | `external-controller` 裸端口、无 secret，本机任意进程可读连接元数据、切节点、改配置 |
| 更新 | HTTPS + SHA256 完整性，但清单无签名，信任押在 GitHub TLS 上 |

结论：只有链路加密，没有企业级的密钥管理、访问控制与审计。

## 2. 本次修复（P0 + P1 + 功能 bug）

### 2.1 `allow-lan` 被 `bind-address` 覆盖（功能 bug）

`allow-lan: true` 时仍固定 `bind-address: 127.0.0.1`，内核只绑回环，局域网内其它设备
根本连不上，开关等于摆设。

修复：`allow_lan` 为真时 `bind-address: 0.0.0.0`，否则 `127.0.0.1`。
（不要写 `*`：YAML 里 `*` 是别名标记，内核会直接报 `yaml: line 3: did not find expected key`。）
涉及 `src-tauri/src/core.rs` 的 `render_config` 与 `src/engine/configRenderer.ts`。

> 注意：开启后 `mixed-port` 是无认证的局域网代理。要共享给不可信网络时，
> 应同时配置 mihomo 的 `authentication` 或只在可信内网使用。

### 2.2 P0：内核 REST 控制口令

- 桌面：`CoreState` 增加 `api_secret: Mutex<String>`，每次连接用 `getrandom`
  生成 16 字节随机 hex，写入配置的顶层 `secret`；`core_traffic` / `core_connections`
  从 state 取口令并带 `Authorization: Bearer`。停止时清空。
- 临时内核同样处理：节点测速（`node_test.rs`）、端点探测（`endpoint_probe.rs`）
  各自生成口令，`/group/PROBE/delay` 带上。
- 安卓：新增 `ApiAuth`（`SecureRandom` → hex，存 `SharedPreferences`）；
  `CoreConfig` 写 `secret`；`CoreRest` 所有请求带 Bearer；`CoreController.isRunning`
  与 `CoreVpnService.awaitController` 的 `/version` 探活同样带口令，避免把 401 误判成「已就绪」。
- 端点探测（`WarpProbe`）与测速（`NodeTester`）的临时配置也带各自口令。

### 2.3 P1：配置文件用后即删

- 桌面：写 `config.yaml` → `-t` 校验 → 启动内核 → 延迟 1.5 秒删除；校验失败、
  用户取消、启动失败三条路径各自即时删除。
- 安卓：`NativeCore.start()` 同步解析完配置并返回 0 后立即 `cfg.delete()`；
  启动失败与 `stopCore()` 补删。`WarpProbe` / `NodeTester` 启动成功后也删配置文件，
  临时目录在结束时整体清理。

## 3. 验收记录（2026-12-01）

桌面（Windows，Tauri release）：

- 连接成功后 `%APPDATA%\com.antun.client\config.yaml` 不存在；
- `curl http://127.0.0.1:9090/version` 与 `/connections` → `401 Unauthorized`；
- 首页实时速率在更新（说明内部请求带对了口令）；
- 开启「允许局域网」后 `netstat` 显示 `0.0.0.0:7890` 与 `[::]:7890`，
  控制口仍只绑 `127.0.0.1:9090`；关闭后回到 `127.0.0.1:7890`。

安卓（MuMu，arm64 release，VLESS 节点出口）：

- 连接成功，会话计时正常；
- 设备内 `toybox nc` 手写 `GET /version`：不带口令与错误口令均返回
  `HTTP/1.1 401 Unauthorized`；
- 首页实时延迟 352 ms、实时速率 102 B/s / 640 B/s、累计 25.9 / 36.0 KB，数据在更新；
- logcat 无「配置删除失败」告警。

## 4. P2：凭据与本地存储加密（1.9.17）

### 4.1 桌面：WARP 私钥 DPAPI 加密

新增 `src-tauri/src/vault.rs`，统一处理"加密落盘"：

- 密文格式 `ANTUN-ENC1:` + Base64(DPAPI blob)。密钥由 Windows 绑定当前登录用户，换用户或换机器解不开；
- `read_text` 读到不带前缀的老明文时照常解析，并**顺手重写成密文**，升级用户无感；
- 所有读写点改走 `vault`：`core::save_credential` / `core::load_credential`、
  `credential_info`、`credential::ensure_identity_with`（含内置身份升级路径），
  以及两个 `#[ignore]` 的真实网络测试。

### 4.2 安卓：WARP 私钥 Keystore 加密

新增 `SecretStore.kt`：AndroidKeyStore 里生成 AES-256（不可导出、与 App uid + 签名绑定），
AES/GCM/NoPadding，IV 与密文拼接后 Base64，前缀同 `ANTUN-ENC1:`。

- 凭证文件从 `credential.json` 改为 `credential.enc`，老文件读到后自动迁移并删除；
- 首次注册仍由 Go 侧写明文，所以先写临时文件 `credential.register.json`，读完立即加密转存并删除；
- 写加密文件失败（Keystore 异常）时退回明文暂存并打日志 —— 宁可少一层加密，也不让用户连不上；
- `credentialInfo` 增加 `encrypted` 字段，设置页「凭证身份」旁显示「本地加密」徽章。

### 4.3 前端：localStorage AES-GCM 加密

新增 `src/lib/secureStorage.ts`，zustand persist 的 storage 层改成"写前加密、读后解密"：

- 密钥也由原生保管：桌面 `storage_key` 命令（密钥文件走 DPAPI）、安卓 `getStorageKey` 桥接（走 SecretStore）；
- 加密 AAD 无、IV 每次随机 12 字节，密文格式 `ENC1:<b64 iv>.<b64 ct+tag>`；
- 覆盖内容：订阅地址、节点分享链接（含 UUID）、收藏节点、策略与统计；
- 老明文存档读到后自动升级成密文；
- 写入仍走 500ms 合并 + 串行 Promise 链，避免后写的值被先写的覆盖；
- **降级**：没有 `crypto.subtle`、拿不到密钥、解密失败 —— 一律退回明文读写，
  行为与升级前一致，绝不让应用因为"加密不可用"起不来。

> 踩坑记录：ES 模块先执行完所有 import 再跑模块体，`initDesktopBridge()` 在 `main.tsx`
> 模块体里，因此 zustand 在 import 阶段触发的那次读写拿不到桥接。首版把失败结果缓存进
> `KEY_CACHE`，导致之后所有写入永久退回明文（界面正常、文件仍是明文，很难发现）。
> 现在失败不缓存，并加 400ms 桥接等待。

### 4.4 验收记录（2026-12-01，1.9.17，Windows release）

| 检查项 | 结果 |
|---|---|
| `warp-credential.json` 内容 | 迁移前 `{"privateKey":"XIW83P3p...`，迁移后 `ANTUN-ENC1:AQAAANCMnd8BFdERjHoAw...`（DPAPI blob 头） |
| 文件内是否还有私钥 | `grep privateKey` → 0 |
| `storage-key.bin` | 已生成，同为 `ANTUN-ENC1:` 密文；`storage_key` 命令返回 44 字符 Base64（32 字节） |
| localStorage `antun-prefs` | `ENC1:...`；切换页面后新值仍为密文且 IV 不同（每次随机） |
| 存储目录明文扫描 | `vless://` / `subscriptionUrl` / `privateKey` 均 0 命中 |
| 应用功能 | 订阅节点 51/92 可读（加密存档解密正常）；点击连接 16 秒内「已连接」；设置页显示「本机独享」「本地加密」 |
| P1 回归 | 断开后 `config.yaml` 不存在 |

> 残余风险：旧版本写进 leveldb 的明文是**逻辑删除**，物理数据块仍留在旧 `.ldb` 里。
> 1.9.26 起提供「本地存储明文清理」解决（见 4.5）。新写入的数据全部是密文。

### 4.5 明文残留清理（1.9.26）

**问题**：LevelDB 只追加不覆盖。1.9.17 之前写下的明文存档被逻辑删除后，物理块仍留在
`*.ldb` / `*.log` 里，`grep subscriptionUrl` 能直接翻出订阅地址与节点 UUID
（实测 1.9.21 设备上 `000005.ldb` 命中）。设置页说「已加密」但磁盘上还有旧明文，
这个落差必须消掉。

**做法**：删库重建。WebView 运行期间数据库文件被 Chromium 持有句柄，同进程删除无效
（Linux 上 unlink 后写入落到不可见的 inode，Windows 上直接拒绝），所以拆成两步：

| 阶段 | 桌面（Rust `scrub.rs`） | 安卓（Kotlin `StorageScrub`） |
|---|---|---|
| ① 备份 + 标记 | `scrub_begin`：全量 localStorage（已是密文）写 `storage-scrub.bak`（DPAPI），读回校验，状态置 `wipe` | 同左，备份走 `SecretStore`（AndroidKeyStore） |
| ② 删库 | 新进程在 `Builder` 之前（WebView2 未创建）删整个 `EBWebView` 目录 | 新进程 `MainActivity.onCreate`（WebView 创建前）删整个 `app_webview` 目录 |
| ③ 恢复 | 前端 `getItem` 里等 `scrub_restore` 取回备份写进新库 | 同左 |

**触发**：启动 3.5s 后原生扫描 `Local Storage` 目录里的明文特征
（`subscriptionUrl` / `vless://` 等），命中才清理；设置页另有手动入口。
扫描结果按「目录总大小 + mtime」缓存，不会每次启动都全量读盘。

**重启**：桌面端 `spawn` 自身 + `--elevated-wait-pid`，旧进程退出后新进程再建 WebView2；
安卓端只结束进程（Android 15 上 `setAlarmClock` 的后台拉起也被 BAL 拒绝，实测 logcat
无异常但 Activity 没起来），遮罩上提前写明「重新打开即可完成」，状态机幂等，重开必然收敛。

**验收**（MuMu Android 15，1.9.21 → 1.9.26 覆盖安装）：

| 检查项 | 结果 |
|---|---|
| 清理前 | `000005.ldb` 命中 `subscriptionUrl`；md5 `45f06f3c…` |
| 备份 | 96,000 B → `storage-scrub.bak` 128,051 B，前缀 `ANTUN-ENC1:`（Keystore） |
| 删库 | `pending wipe ok=true path=/data/user/0/com.antun.app/app_webview` |
| 清理后 | `000005.ldb` md5 `97b8ba8d…`（全新）；`subscriptionUrl` / `vless://` 0 命中 |
| 数据 | 4 订阅 / 92 节点、已选节点、70/92 测速结果、当前页、公告已读状态全部恢复 |

## 5. P3：更新清单签名与日志脱敏（1.9.18）

### 5.1 更新清单签名

**问题**：清单 `update.json` 决定「下哪个包、用哪个 SHA256 校验」。原来是纯 HTTPS +
GitHub 账号保护，一旦账号被盗、Release 资产被替换，客户端会把攻击者的安装包当新版装上去。
SHA256 只证明「下载到的文件与清单一致」，而清单本身没有任何可信来源。

**方案**：ECDSA P-256 + SHA-256 签名，公钥内嵌客户端，私钥只在本机 `.keys/`。

| 环节 | 实现 |
|---|---|
| 私钥 | `.keys/update-signing-key.pem`（PKCS#8，已 gitignore，不进仓库、不进 CI） |
| 签名 | `node scripts/sign-update-manifest.cjs update.json` → `update.json.sig`（DER 转 base64） |
| 桌面验签 | `app_update.rs`：`ring::ECDSA_P256_SHA256_ASN1`，公钥为裸点（65 字节） |
| 安卓验签 | `AppUpdate.kt`：`SHA256withECDSA` + `X509EncodedKeySpec`，公钥为 SPKI |
| 清单来源（安卓） | 通过 API asset 通道下载 `update.json` 与 `.sig`，版本号/包名/SHA256 **一律取自签名清单** |
| 交叉核对 | 安卓额外比对 GitHub API 的 `digest` 与清单 sha256，任一不符即拒绝 |
| 版本一致性 | Release 的 `tag_name` 必须与清单 `version` 相同；桌面端还要求包名含版本号 |

**拒绝路径（全部硬失败，没有「验不了就放行」）**：

- 签名文件缺失、为空、base64 非法、验签失败；
- 清单版本与 Release 标签不一致；
- 清单里没有本机 ABI 的条目；
- 安装包 SHA256 与 Release 记录的 digest 不一致。

**防回滚**：旧清单重放无害——`is_newer` 判定不通过就不会提示更新，安装入口也会再判一次。

> 公钥是「一次性」的：换密钥必须发版，否则老客户端验不过新清单。私钥丢失同理。

### 5.2 日志脱敏

**问题**：内核 `log-level: info` 把每个连接的目标域名写进 `core.log`，等于在磁盘上留一份
访问记录；节点分享链接（含 UUID/密码）、订阅 token、WARP 私钥也可能随错误信息落盘。

**方案**：

1. **日志级别降到 `warning`**（桌面 `core.rs` / `configRenderer.ts`，安卓 `CoreConfig.kt`）：
   逐连接的目标域名不再记录，配置错误、端口占用、握手失败仍在 warning 以上。
2. **逐行脱敏**（`src-tauri/src/redact.rs` / `android/.../Redact.kt`，规则一致）：
   - `vless://uuid@host` → `vless://***@host`
   - `token=xxx` / `uuid=xxx` / `password=xxx` → `***`
   - `secret: xxx` / `privateKey: xxx` → `***`
   - IP 与域名**保留**：端口冲突、DNS 失败全靠它们定位，脱敏过头日志就废了。
3. **桌面实现**：内核 stdout/stderr 改为管道，两个读线程逐行脱敏后写 `core.log`
   （必须有人读，否则管道缓冲满了内核会阻塞在写日志上）。
4. **安卓实现**：日志由 Go 内核直接写文件，拿不到逐行钩子，改为内核停止后整体重写脱敏；
   超过 2 MB 直接删除（下次连接会重建）。logcat 里的测速 URL 也去掉了查询串。

### 5.3 内核更新纳入签名链

**问题**：内核更新（`core_update.rs`）原来是「调 GitHub API 拿最新 release → 下载 exe → 直接换掉」，
全程没有完整性校验。mihomo 走 MetaCubeX 官方仓库、Psiphon 走 AnTun Release，
等于「谁改了那个 release，就装谁」。这条路径的后果比应用更新更直接：
被换掉的是 `%APPDATA%/com.antun.client/mihomo.exe`，连接一次就执行一次。

**方案**：与应用更新**同一把钥**，签一份内核清单 `core/core-update.json`。
客户端只安装清单里登记过的版本，并且替换前强制校验 SHA256 —— 直接拉「上游最新」的代码路径已删除。

| 环节 | 实现 |
|---|---|
| 清单位置 | 仓库 `core/core-update.json` + `.sig`，客户端三路并发取：raw.githubusercontent / jsDelivr / `ghfast.top` 镜像 |
| 清单内容 | 每个组件 `version` / `url` / `asset` / `sha256` / `size`，不含任何执行逻辑 |
| 验签 | 与 `update.json` 共用 `integrity.rs` 里的公钥与失败语义，不复制第二份 |
| 版本约束 | 清单没登记的组件、空 URL、非 https（回环地址除外，仅本地测试）→ 一律拒绝 |
| 完整性 | `sha256` 必须存在；下载后校验 size + sha256，不符则删文件并报错，旧内核原样保留 |
| 已是最新判定 | mihomo 从 `-v` 解析 tag 比对；Psiphon 读不出版本号（Build Date 为空），改比文件哈希 |
| 清单生成 | `node scripts/generate-core-manifest.cjs`：拉上游 → 下载 → 算哈希 → 写入 → 就地签名 |
| 编译期护栏 | 单测用 `include_str!` 加载仓库内的清单与签名并验签，只改 json 忘重签会直接测试失败 |

**为什么不在清单缺失时回退到「GitHub 最新」**：那正是原来的攻击面。宁可这次更新失败
（用户继续用内置内核），也不安装来路不明的可执行文件。三条渠道全挂时，内核更新不可用，
应用更新与连接不受影响。

**Psiphon 组件的现状**：`psiphon.exe` 从 1.8.9 起未再挂到新 Release，清单登记的是
最近一份带该资产的 release（v1.8.8），其 SHA256 与安装包内置副本完全一致 ——
所以点更新会返回「已是最新」，而不是把用户降级。要换 Psiphon 版本，先把新 exe 挂到某个
release，再重跑清单脚本。

**替换时的瞬时占用**：Windows 上 `%APPDATA%/mihomo.exe` 会被短暂占用（状态页刚跑过
`mihomo -v`、杀软在扫描刚写下的 60 MB 可执行文件），首次 rename 可能报
`os error 32`。`replace_file` 现在重试 5 次 × 300 ms，仍失败才把错误抛给用户。

### 5.4 发版流程变更（重要）

签名是发版的强制步骤，漏了会导致客户端拒绝更新：

```bash
node scripts/generate-update-manifest.cjs 1.9.18 <setup.exe> <notes.md> .tmp-rel/update.json \
  --arm64 <arm64.apk> --v7a <v7a.apk>
node scripts/sign-update-manifest.cjs .tmp-rel/update.json .tmp-rel/update.json.sig
node scripts/sign-update-manifest.cjs --verify .tmp-rel/update.json .tmp-rel/update.json.sig

gh release create v1.9.18 --verify-tag --notes-file <notes.md> \
  <setup.exe> <arm64.apk> <v7a.apk> .tmp-rel/update.json .tmp-rel/update.json.sig
```

五个资产缺一不可：`update.json` 少签名，客户端会因为「无签名」直接拒绝更新。

内核清单与应用发版解耦，只在**要换内核版本**时动：

```bash
node scripts/generate-core-manifest.cjs                    # 拉上游最新 + 就地签名
node scripts/sign-update-manifest.cjs --verify core/core-update.json   # 自校验
# 把 core/core-update.json 与 .sig 一起 commit，然后 push main
```

客户端走仓库 raw，不需要发新 Release；私钥不在仓库，所以仓库被改写也签不出新清单。

### 5.5 验收记录（2026-12-01，1.9.18）

| 检查项 | 结果 |
|---|---|
| 三端验签一致性 | Node 签 → ring 验 `ok`、Java（同 Kotlin 路径）验 `verify=true` |
| 篡改检测 | 改一个字段后 ring 报「签名无效」、Java `verify=false` |
| 空签名 / 非法 base64 | 均返回明确错误，不进入下载 |
| 桌面端到端 | 本地签名清单 → 正常提示新版本；篡改清单 → 报签名无效且不下载 |
| 日志脱敏 | `core.log` 中 `vless://` 凭据、`token=`、`secret:` 均为 `***`；plain 行不受影响 |
| 日志级别 | 连接后 `core.log` 不再出现逐连接目标域名 |
| 内核签名 e2e（`scripts/verify-1.9.18-core-signature.cjs`） | 8 个场景全部通过，清单走 http 网络路径（复刻 raw 分支） |
| ├ 正常安装 | 签名清单 → 下载 → 校验 → 解压 → 替换；用户目录 `mihomo.exe` 执行 `-v` 输出 `Mihomo Meta v1.19.34` |
| ├ 重复点击 | `needsRestart=false`，直接返回「已是最新」，不重复下载 22 MB |
| ├ 篡改清单 | 改 `sha256` 不重签 → 「内核清单签名无效」，旧内核未被替换 |
| ├ 哈希不符 | 签名合法但 `sha256` 全 0 → 「SHA256 不匹配」并删除下载文件，旧内核未被替换 |
| ├ 签名缺失 | 取不到 `.sig`（404）→ 「拒绝在无签名的情况下更新」 |
| ├ 组件未登记 | 清单只有 mihomo 时点 psiphon → 「签名清单未登记 psiphon 组件」 |
| ├ Psiphon 安装 | 登记的主件与内置副本同哈希，仍走完整下载+校验+替换，落地哈希与清单一致 |
| └ 清单缺失 | 清单 404 → 「拒绝在无签名清单的情况下更新」 |
| 单元测试 | `cargo test --lib` 70 passed（新增 `integrity` 4 个、`core_update` 6 个；含仓库内清单与 `.sig` 的配对校验） |

## 6. 仍未处理

1. 内核清单依赖仓库 raw 可达（raw / jsDelivr / ghfast 三路并发），全挂时内核更新不可用；连接与应用更新不受影响；
2. 内核组件类型在代码里写死 `mihomo` / `psiphon` 两种，新增组件需要同步改 `core_update.rs`；
3. 安卓 APK 安装包本身的签名未在客户端内二次校验（依赖系统安装器验签）；
4. ~~旧版本写进 leveldb 的明文物理块需要 compaction 才会消失~~ —— 1.9.26 起用「删库重建」
   解决（见 4.5）：启动时扫描命中即自动清理，设置页也有手动入口。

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

> 残余风险：旧版本写进 leveldb 的明文是**逻辑删除**，物理数据块仍留在旧 `.ldb` 里，
> 需 compaction 或「清除应用数据后重新导入」才会彻底消失。新写入的数据全部是密文。

## 5. 仍未处理（P3）

1. 更新清单签名（minisign / cosign）与防回滚；
2. 日志脱敏（`log-level: info` 会记录目标域名与出站地址，不含密码）。

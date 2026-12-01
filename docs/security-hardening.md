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

## 4. 尚未处理（P2 / P3）

1. 凭据加密存储：桌面 DPAPI，安卓 Keystore AES-GCM；
2. localStorage 里的订阅 URL / 分享链接加密（WebCrypto + 设备密钥）；
3. 更新清单签名（minisign / cosign）与防回滚；
4. 日志脱敏（`log-level: info` 会记录目标域名与出站地址，不含密码）。

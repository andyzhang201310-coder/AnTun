# AnTun 安卓 / TV 端：可行性与体积分析

> 状态：需求分析稿，未动任何桌面端代码。
> 数据来源：本机安装包、GitHub Release 资产、官方源码构建脚本，均为 2026-11-28 实测取值，非估算。

---

## 0. 结论先行

1. **`mihomo.exe` / `psiphon.exe` 在 Android 上不能直接用**，但不是坏消息：两者都是 Go 开源项目，**换目标平台重编即可**，官方都已备好 Android 构建产物（mihomo → `libclash.so`，psiphon → `ca.psiphon.aar`），功能与桌面版是同一份源码，不是"类似功能"。
2. **安装包的大头只有一个：mihomo 核心 61 MB**。官方 Android 专用构建（CMFA 的 `cmfa` 裁剪标签）也是 60.77 MB，说明**没有可裁的余地**；能省的只有 geo 数据（21.6 MB）和 psiphon（30 MB），合计约 20 MB 下载体积。
3. **"自己写一份功能完全一样的核心"不成立**：不是工作量的问题，是 psiphon 依赖它自己的服务端网络，客户端重写也没用；mihomo 的协议面（ss/vmess/vless/trojan/hysteria2/tuic/wg/masque + reality/ws/grpc）追平要按年计。真正该自己写的，是 AnTun 自己那层（配置生成、订阅解析、探测）。
4. **"支持老安卓"的真实下限是 Android 5.0（API 21）**，这条由 Go 运行时与 CMFA 的既成事实共同决定；但如果走 WebView 复用 UI 的路线，下限会被系统 WebView 版本抬到 **Android 8 左右**（理由见 §5）。TV 盒子常见的 Android 4.4 **必须放弃**。

---

## 1. 体积实测：钱花在哪

### 1.1 桌面版现状（对照基准）

| 文件 | 大小 |
|---|---|
| `mihomo.exe` | 61,247,488 B（58.4 MiB） |
| `psiphon.exe` | 22,463,488 B（21.4 MiB） |
| `AnTun_1.8.6_x64-setup.exe`（NSIS/LZMA） | 24,031,507 B（22.9 MiB） |

两个核心原始合计 79.8 MiB，压进安装包后整包才 22.9 MiB —— 压缩比约 **3.5×**。这个数字很重要：它说明 Go 二进制**可压缩性极好**，下载体积和安装体积是两回事。

### 1.2 Android 侧同源产物的真实体积

| 组件 | 原始 | 压缩后（gz/zip） | 说明 |
|---|---|---|---|
| mihomo `android-arm64` | **61.04 MiB** | 20.75 MiB | v1.19.34 官方 Release，解压后与本机 `mihomo.exe` 仅差 0.2 MiB |
| mihomo `android-armv7` | ~61 MiB | 21.07 MiB | 32 位设备用 |
| mihomo `libclash.so`（CMFA 内） | **60.77 MiB** | 20.59 MiB | CMFA 用 `foss,with_gvisor,cmfa` 裁剪标签构建 —— 仍 60.77 MiB |
| psiphon `libgojni.so` arm64 | **29.89 MiB** | 9.97 MiB | v2.0.43 官方 `ca.psiphon.aar` |
| psiphon `libgojni.so` v7a | 28.99 MiB | 10.50 MiB | |

**关键判断**：CMFA 是"为 Android 专门裁剪过的 mihomo"，体积与本机 Windows 版几乎一致（60.77 vs 61.25 MiB）。因此**不要期待通过裁剪协议/功能把核心做小**，61 MB 是硬常量。

顺带排除一个常见误解：能不能 strip 掉调试信息？我把 mihomo 的 Android ELF 段表拆开看了——**已经没有 `.debug_*` 段**（官方构建已 strip），剩下最大的 `.gopclntab` 18.7 MB 是 Go 运行时做栈回溯与反射所必需的，删掉直接崩。**strip 收益为零。**

### 1.3 CMFA 官方 APK 的完整构成（45.46 MiB，arm64）

| 条目 | 原始 | zip 后 | AnTun 是否需要 |
|---|---|---|---|
| `lib/arm64-v8a/libclash.so` | 60.77 MiB | 20.59 | **必需** |
| `assets/BundleMRS.7z` | 8.95 | 8.95 | 不需要（规则集商店） |
| `assets/ASN.mmdb` | 8.63 | 4.88 | 不需要（IP→ASN，AnTun 用 ip-api 在线查） |
| `assets/geoip.metadb` | 8.02 | 3.98 | **不需要**（AnTun 配置里没有 GEOIP 规则） |
| `lib/arm64-v8a/libbarhopper_v3.so` | 4.72 | 2.01 | 不需要（ML Kit 扫码） |
| `assets/geosite.dat` | 4.15 | 1.24 | **不需要**（无 GEOSITE 规则） |
| `classes.dex` | 3.47 | 1.49 | 需要（我们自己的代码） |

AnTun 的 Rust 核心恒为 `MATCH,PROXY` + 域名级 REJECT（广告拦截），**从不读 geoip/geosite**（这是桌面版遗留的已知待办：要接"绕过大陆"才需要这两个库）。所以 Android 版可以**一个 geo 文件都不带**，直接省 16.4 MiB 压缩体积。

---

## 2. 为什么 exe 不能直接用

三层硬约束，任何一条都足以否决：

1. **格式**：`.exe` 是 PE 格式，Android 内核是 Linux，没有 PE 加载器；`psiphon.exe` 还链接了 Win32 API（ReadConsoleInput、注册表），不存在兼容层。
2. **执行权限**：Android 10（API 29）起禁止从应用私有目录 `execve`（W^X 限制）。唯一可执行的位置是 `nativeLibraryDir`（即 APK 里的 `lib*.so`），且必须按 `.so` 命名。
3. **常驻与生命周期**：即便塞进 `lib/`，`exec` 出来的子进程不受 VpnService 生命周期管理，被系统冻结/杀死后无法联动。

### 正确的两条路（都是官方支持的）

**mihomo → 编译成 `libclash.so`，JNI 加载**

CMFA 的做法（已核对源码）：Go 源码经 `golang-android` 插件（gomobile 系）编译成 `libclash.so`，build tags 为 `foss,with_gvisor,cmfa`，通过 JNI 直接调用。**同进程，无 exec，无 root。**

TUN 的接入方式也确认可行：mihomo 配置里有 `tun.file-descriptor` 字段，直接吃 VpnService `establish()` 返回的 fd：

```yaml
tun:
  enable: true
  file-descriptor: 42   # VpnService.establish() 给的 fd
  stack: gvisor
```

也就是说：**VPN 权限由 Java 侧申请，包处理完全交给 Go 核心**，与桌面版 `stack: gvisor` 的配置逻辑一致，配置生成代码可以基本照搬。

**psiphon → 官方 `ca.psiphon.aar`**

Psiphon 官方每个 Release 都发 `Psiphon-Android-Library.zip`（v2.0.43 为 42.28 MiB），内含 `ca.psiphon.aar`，`jni/<abi>/libgojni.so` + `classes.jar`，走 gomobile 回调模型（不是桌面版的 stdin JSON 控制协议）。**这也是 Psiphon 官方 Android 客户端在用的同一套东西。**

### 代价：丢掉"核心热更新"

桌面版 `core_update.rs` 会从 GitHub 拉新版 mihomo/psiphon 替换可执行文件。**Android 上做不到**——`.so` 打进 APK，不能替换、不能 exec。核心更新只能随 App 版本走。这是架构层面的能力缺失，需要在产品上接受（或做"下载新 APK 引导安装"）。

---

## 3. "自己写一份功能完全一样的核心"——逐项判断

| 层 | 能否自写 | 判断依据 |
|---|---|---|
| 传输协议（ss / vmess / vless / trojan / hysteria2 / tuic / wireguard / masque） | ❌ 不建议 | 订阅解析代码里已有 `ss/vmess/vless/trojan/socks5/http` 六种；每种还要叠 TLS / uTLS / REALITY / WS / gRPC / H2 变体。这是 mihomo 十年积累，自写等于从零造一个 mihomo，且要长期追协议演进 |
| TUN 协议栈（gVisor） | ❌ 不建议 | 用户态 TCP/IP 栈，几万行，mihomo 直接复用 gVisor |
| DNS 引擎 / 规则引擎 / provider | ❌ 不建议 | 同上 |
| Psiphon 的混淆通道 | ❌ **不可能** | Psiphon 是"客户端 + 服务端 + 服务器列表 + 反馈系统"的整套系统。客户端开源，**服务端与服务器网络不归你控制**。自己写客户端只能连它自己的服务端，等于重写它的客户端，还是得依赖它的网络 |
| AnTun 自己那层（配置生成、订阅解析、端点探测、节点测速、WG 握手探测、同步） | ✅ 应该自己做 | 这是产品差异所在，桌面在 Rust 里已有 ~6.9k 行，Android 必须有自己的实现 |
| geo 数据 / 规则集商店 / ML Kit 扫码 | ✅ 可以不要 | 见 §1.3，省 16.4 MiB |

**结论**：所谓"缩小安装包"的可行空间，不在核心，在**外围**——geo 数据（省 16.4 MiB）、psiphon（省 10 MiB 下载 / 30 MiB 安装）、扫码库（省 2 MiB）。核心 61 MiB 减不动。

### 还有一层不能忽略：许可证

- mihomo：**GPL-3.0**
- psiphon-tunnel-core：**GPL-3.0**

桌面版是 `exec` 子进程（进程边界较清晰），Android 是 **JNI 同进程链接**——GPL 的"衍生作品"主张会强得多。这属于产品/法律决策，不是技术决策：要么 App 整体按 GPL 开源分发，要么重新评估这条路。我无法替你下结论，但**这必须在动手前定下来**，否则代码写完了发现许可不通就白干。

---

## 4. 体积预算：三档方案

前提：不含 geo 数据；Kotlin/Compose 外壳按 5 MiB 估（空壳 Compose 工程实测常在 4–6 MiB，需实测确认）。

| 方案 | 下载体积 | 安装占用 | 适用 |
|---|---|---|---|
| **档 1**：仅 mihomo，arm64 单 ABI，`.so` 压缩 | **≈ 26 MiB** | ≈ 66 MiB（+ odex 约 72 MiB） | 手机主推，TV 新盒子 |
| **档 2**：mihomo + psiphon，arm64 单 ABI | **≈ 36 MiB** | ≈ 96 MiB（+ odex 约 102 MiB） | 需要 Psiphon 兜底时 |
| **档 3**：universal（arm64 + v7a + x86_64） | ≈ 62 MiB | ≈ 190 MiB | 不推荐，除非只发一个包省事 |

补充两点：

- **`.so` 压不压缩是个显式取舍**：压缩（`extractNativeLibs=true`）→ 下载小 3×，但装机时解压、占双份空间、首启慢；不压缩 → 下载=安装体积（档 1 约 66 MiB），启动快、Play 推荐。**侧载场景建议压缩，Play 分发让 App Bundle 自己决定。**
- **32 位设备必须单独出包**（`armeabi-v7a`）。国内 TV 盒子相当比例是 32 位 + 1–2 GB RAM，v7a 包体积与 arm64 基本一致，**分 ABI 出两个 APK** 比 universal 省一半下载量。

### 与桌面对照一下

桌面安装包 22.9 MiB 里塞了两个核心；Android 档 1 是 26 MiB。**下载体积其实同量级**，用户对桌面的接受度可以直接迁移过来。真正需要向用户解释的是"装完占 70 MB"——这是 Go 即时编译产物不可压缩的本质，CMFA（同类产品，45 MiB / 装后 100 MiB）已经把这个预期教育过了。

---

## 5. 架构选型

现有资产：React/TS 前端 **7.3k 行 / 857 个 i18n key**；Rust 侧 **6.9k 行**（`core.rs` 2309 行为主）。

| 方案 | UI 复用 | 最低版本 | 额外体积 | TV 适配 | 判断 |
|---|---|---|---|---|---|
| **A. Tauri 2 Android** | 100% | **API 24**（官方明确不支持 < 7.0） | Rust `.so` 约 8–12 MiB | 差：D-pad 焦点、旧 WebView | 复制桌面最省事，但被 minSdk 24 和 TV 体验卡死 |
| **B. Kotlin + Compose** | 0（重写） | **API 21** | 无 | 好（Compose for TV / 焦点系统） | 最干净，工期最大 |
| **C. Kotlin 壳 + WebView 复用 React** | ≈100% | 名义 21，**实际 ~API 26** | 无 | 差 | 抢进度可用，但见下方 CSS 实测 |
| **D. Flutter** | 0 | API 21 | +8–12 MiB | 中 | UI 仍要重写，还多一层引擎，不划算 |

### 方案 C 的隐藏成本（实测，不是推测）

我扫了 `src/index.css`：用了 4 处 `color-mix()`、61 处 `gap:`。`color-mix` 需要 Chromium 111+（2023 年），`gap` 在 flexbox 里需要 Chromium 84+。

- Android 5/6 设备的系统 WebView 早已停止更新（大量国产 TV 盒子/低端机 WebView 停在 40–80），`gap` 一失效整个布局塌掉；
- 即便设备能升级 WebView，Chrome 也已放弃 Android 5/6 支持。

**所以"WebView 复用 UI"的实际下限是 Android 8 左右，不是 21。** 如果产品要求真的到 5.0，方案 C 直接被否。

### 我倾向的组合

**一个 Android 核心模块 + 两套 UI 表面**：

```
:core-service     独立进程(:core)，ForegroundService + VpnService
  ├─ JNI → libclash.so   （mihomo，吃 file-descriptor）
  └─ JNI → libgojni.so   （psiphon，可选，动态特性）
:core-api         Kotlin 门面：连接/断开、状态流、流量统计
  ├─ 配置生成（照搬 Rust 的 render_config 逻辑与模板）
  ├─ 订阅解析 / 端点探测 / 节点测速
  └─ mihomo REST 客户端（127.0.0.1:9090，与桌面同一套 /traffic、/connections）
:app-phone        Compose 手机 UI（复用现有设计稿与 i18n 文案）
:app-tv           Compose TV UI（10 英尺布局 + D-pad 焦点）
```

- **独立进程**是必须的：两个 Go 运行时同进程，GC 峰值叠加，1 GB RAM 的 TV 盒子会 OOM；分进程后还能"psiphon 崩了不影响隧道"。
- **Rust 能不能复用？** 值得评估但别指望白拿：`core.rs` 里有 22 处 `tauri::` 引用，抽成纯库需要先做一层 adapter。抽出来（`antun-core` + `cargo-ndk`，约 8–12 MiB `.so`）能省掉 6.9k 行的 Kotlin 重写，代价是引入第 4 套工具链（Kotlin + Go + Rust + Gradle）。**我的建议：先按 Kotlin 重写核心逻辑（量不大、逻辑清晰），Rust 复用留作后手**——因为 Android 侧本来就要重写"启动核心/接管 fd"这一段，Rust 那半边的复用收益没有想象中大。
- **UI 顺序**：手机优先（用户基数、迭代快），TV 复用同一 `:core-service` 换 UI。TV 的首屏要重新设计成"上下焦点 + 大字号"，不能直接缩放手机布局。

---

## 6. 老设备与 TV 的具体约束清单

**能力会被砍掉的（Android 与桌面语义不同）**

| 桌面能力 | Android 对应 | 影响 |
|---|---|---|
| 系统代理模式（proxy） | **不存在**。只能 VpnService TUN（`setHttpProxy` 仅 API 29+ 且不可靠） | 捕获模式简化为单一 TUN，配置里 `capture_mode` 可去掉 |
| 核心热更新 | 无 | 见 §2 |
| 以管理员重启 | 无 | 首次连接弹 VpnService 授权即可 |
| 连接明细的应用图标 | `PackageManager.getApplicationIcon(uid→pkg)` | **更简单**：不用 ToolHelp/ExtractIcon 那套 Win32，直接按 UID 查包名+图标 |
| 连接明细按进程归属 | `/proc/net/{tcp,udp}` + UID 反查 | 需实测：新版 Android 对 `/proc/net` 可见性有收紧，可能只能做到"按 UID 归组" |
| 允许局域网 | 无意义 | 删除该开关 |
| 扫码导入订阅 | CameraX + ZXing（约 0.5 MiB） | **TV 上没有摄像头** → 改为"手机扫码后经局域网同步推给 TV" |

**新增能力（Android 独有，值得做）**

- **分应用代理**：`VpnService.addAllowedApplication()`，TV 上尤其有用（只代理某几个 App，盒子其余流量直连）。
- **开机自启 + 常驻 VPN**：`BOOT_COMPLETED` + 系统"始终开启的 VPN"。

**TV 的清单**

- `LEANBACK_LAUNCHER` intent filter + 320×180 banner；`android.software.leanback` 设 `required=false`；`android.hardware.touchscreen` 设 `required=false`（CMFA 的清单里就是这么写的，可直接照抄）。
- D-pad 焦点：每个可点元素都要有 `focusable` 与可视焦点框；禁用依赖 hover 的交互（现有 UI 里不少 tooltip 靠 hover）。
- 输入：TV 用遥控器输订阅 URL 是灾难 —— 只能靠"手机推配置"或"二维码给手机扫"。现有 `sync.rs`（544 行，局域网同步）正好可以复用成这个通道，这是 TV 端体验的关键。
- **Android 4.4 盒子（API 19）直接放弃**：Go 运行时（1.21+）下限就是 API 21，没有任何变通。

---

## 7. 需要你拍板的 6 件事

1. **最老要支持到哪个 Android 版本？** 5.0 / 7.0 / 8.0 —— 这个决定直接否掉或放行 WebView 方案。手上有具体要覆盖的 TV 盒子型号/系统版本吗？
2. **首发是否必须带 Psiphon？** 带 = +10 MiB 下载、+30 MiB 安装、+1 个 Go 运行时；不带 = 体积与内存都轻，但 WARP 被封时没有兜底。
3. **分发渠道**：仅侧载（可分 ABI 出两个 APK，最省体积）／Google Play（App Bundle，targetSdk 需 35）／国内商店（各家另有要求）？
4. **许可策略**：mihomo 与 psiphon 均为 GPL-3.0，JNI 同进程链接。App 是否接受整体 GPL 开源？
5. **UI 路线**：接受 Compose 重写（TV 体验好、下限 API 21），还是先用 WebView 复用抢进度（下限抬到 API 26 且 TV 体验差）？
6. **TV 端"只代理指定应用"**是否要作为首版功能？

---

## 8. 建议的落地顺序（确认上面 6 点之后）

1. **技术验证（1 个项目）**：空壳 APK + `libclash.so` + VpnService fd → 打通一条 WARP 连接，实测 v7a 1 GB 盒子与 arm64 手机的内存/CPU/首连耗时。
2. **核心模块**：移植配置生成（先与桌面 `render_config` 输出做逐字节 diff，保证行为一致）+ 订阅解析 + 状态流。
3. **手机 UI（MVP）**：连接/断开、节点列表、设置、日志 —— 对齐桌面 HomePage / NodesPage / SettingsPage 的信息架构。
4. **TV UI**：10 英尺布局 + 手机扫码推送配置。
5. **可选层**：Psiphon 动态特性（按需下载）、分应用代理、开机自启。

第 1 步就是"能不能做"的判决点：如果 v7a + 1 GB RAM 上 gVisor 栈扛不住，整个老设备策略要重定（比如老设备只给"仅代理模式 + 不抓全局"，或者干脆不支持 TUN 只做 HTTP 代理给浏览器用）。

---

## 9. 决策结果（2026-11-29）

§7 的六问已定，实施细节见 `docs/android-build.md`：

1. 最低版本 **Android 8.0（API 26）**；
2. UI 走 **Kotlin 薄壳 + WebView 复用 `dist/`**（不是 Compose 重写，也不是 Tauri 2 Android）；
3. 首发 **不带 Psiphon**，改按需下载；
4. 许可证 **整体 GPL-3.0**（见根目录 `LICENSE` 与 `NOTICE`）；
5. 仅侧载，**arm64 + v7a 两个 APK**，手机与 TV 共用一个包；
6. TV「只代理指定应用」留到后续版本。

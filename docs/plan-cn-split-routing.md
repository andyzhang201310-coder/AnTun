# 国内分流改造方案（只出方案，未改代码）

> 目标：解决「183 条域名覆盖不足」+「国内域名用境外 DNS 解析」两个问题，
> 在**不引入 geosite.dat / geoip.metadb、不依赖首次联网**的前提下把直连覆盖率提上来。
>
> 结论：不采用下载式 GEOIP，改用**随包分发的静态规则集**（域名 + 国内 CIDR 双判据），
> 由 mihomo 的 `rule-providers`（`type: file`）承载，一份清单同时喂路由和 DNS。

---

## 1. 现状核查（全部为当前代码实测）

| 环节 | 位置 | 现状 |
|---|---|---|
| 清单本体 | `android/app/src/main/assets/cn-direct-domains.txt` | **183 条**，5,860 B |
| 桌面读取 | `src-tauri/src/cn_direct.rs:17` `include_str!` | 编译期内联，与安卓共用同一文件 |
| 安卓读取 | `android/.../CnDirect.kt:26` | assets + 进程内缓存 |
| 路由注入 | `src-tauri/src/core.rs:1201` `cn_rules` | 逐条内联成 183 行 `DOMAIN-SUFFIX` |
| DNS 注入 | `src-tauri/src/core.rs:965-972` `render_dns` | 逐条铺 183 行 `nameserver-policy` |
| 安卓路由/DNS | `CoreConfig.kt:187-194` / `:303-306` | 同口径 |
| 规则顺序 | `core.rs:1244-1252` | 内网 → local → 用户规则 → 广告 → cn 域名 → MATCH |
| IP 判据 | — | **完全没有**：纯 IP 访问国内资源一律走代理 |

两个结构性缺陷：

1. **DNS 侧逐条展开**：183 条就是 183 行配置。扩到千条级后配置膨胀、每次启停重新解析。
2. **缺 IP 判据**：`MATCH,PROXY` 会吃掉「App 直接连 IP」「CDN 回源」这类流量，
   哪怕目标就在国内。

---

## 2. 目标与非目标

**做**
- 域名清单扩到约 700 条（主流全覆盖，对齐 Karing 的 617 条量级）
- 新增国内 CIDR 判据（5,403 条），兜住长尾与纯 IP 访问
- DNS 分流从 183 行压到 1 行（引用规则集）
- 运行期零联网、零额外 DNS 解析（详见 §4.4）

**不做**
- 不引入 `geoip.metadb`（8.13 MiB）与 `geosite.dat`（需联网下载）
- 不动协议、节点、自更新、广告拦截逻辑
- 不改 `proxy_mode` 三档语义（本次不修「global/custom 等价」那个老问题）

---

## 3. 数据层

### 3.1 文件清单

| 文件 | 现状 | 目标 | 用途 |
|---|---|---|---|
| `assets/cn-direct-domains.txt` | 183 条 / 5,860 B | 约 700 条 / 约 18 KB | 域名判据（保留，继续兜底） |
| `assets/cn-ip-cidr.txt` | 无 | **新增** 5,403 条 / 116 KB | IP 判据 |

两个文件仍然只维护一份、两端共用（沿用 `adblock-domains.txt` 的做法）。

### 3.2 来源与许可（关键，不能踩坑）

实测许可状态：

| 来源 | 许可 | 可用性 |
|---|---|---|
| `Loyalsoldier/clash-rules` | **GPL-3.0** | ✅ 与本项目 GPL-3.0 兼容 |
| `KaringX/karing-ruleset` | **无 LICENSE 文件**（GitHub API 返回 404） | ❌ 不可直接抓取，仅可参考设计 |
| APNIC delegated 数据 | 公开注册数据 | ✅ 可作为 CIDR 的交叉校验来源 |

因此：

- **CIDR**：取 `Loyalsoldier/clash-rules` 的 `cncidr.txt`（5,403 条，116 KB，`payload: - 'x.x.x.x/nn'` 格式）
- **域名**：现有 183 条 + 用同一仓库 `direct.txt`（约 10 万条，2.17 MB）做**候选池**，
  按「国内主流站 + 关键基础设施」人工筛选到约 700 条，写入仓库后**不再运行时抓取**
- 两个 txt 随仓库提交，`scripts/sync-cn-rules.cjs` 只作为维护工具（手动跑），
  不参与构建，保证「克隆下来就能离线构建」

> 注意：项目 `LICENSE` 是 GPL-3.0，但 `tauri.conf.json:42` 的 copyright 写的是
> `MIT License`，两者不一致。本次顺手改正，避免版权声明与分发条款打架。

### 3.3 为什么不用 mrs 压缩

`.mrs` 能把 617 条域名压到 4.4 KB（Karing 的做法），但需要额外转换工具链，
且本方案体积已在 130 KB 量级（见 §7），压缩收益不足以抵消复杂度。
列为 P2 可选项。

---

## 4. 配置层

### 4.1 rule-providers 块

```yaml
rule-providers:
  cn-domain:
    type: file
    behavior: domain
    format: yaml
    path: '<RULES_DIR>/cn-domain.yaml'
  cn-ip:
    type: file
    behavior: ipcidr
    format: yaml
    path: '<RULES_DIR>/cn-ip.yaml'
```

`<RULES_DIR>` 必须是**绝对路径**：桌面端启动内核只传 `-f config.yaml`、没传 `-d`
（`core.rs` 无 `-d` 参数），相对路径的基准目录不可控。安卓端虽传了 `-d filesDir`
（`CoreVpnService.kt:137` `NativeCore.init(home)`），也统一走绝对路径，两端同口径。

`type: file` + `behavior: domain/ipcidr` + `format: yaml` 已在真实内核
**mihomo v1.19.33** 上实测通过（`configuration file test is successful`，加载 25 ms）。

### 4.2 规则顺序（改动前 → 改动后）

```
改动前                                改动后
─────────────────────────────        ─────────────────────────────
IP-CIDR CN_DNS  x2                   IP-CIDR CN_DNS  x2
IP-CIDR 内网     x5                   IP-CIDR 内网     x5
DOMAIN-SUFFIX,local                  DOMAIN-SUFFIX,local
用户规则                             用户规则            ← 显式配置优先
广告 REJECT                          广告 REJECT
DOMAIN-SUFFIX x183 → DIRECT          RULE-SET,cn-domain,DIRECT
MATCH,PROXY                          RULE-SET,cn-ip,DIRECT,no-resolve
                                     MATCH,PROXY
```

三点设计理由：

1. **域名判据放在 IP 判据之前**。域名匹配是纯字符串比对，零成本、结果确定；
   反过来则每个域名请求都要先解析 IP（`no-resolve` 下则完全匹配不到）。
   Karing 把 `ChinaIp` 放前面是为了让「托管在国内云的境外站」也直连，
   我们**不想要这个行为** —— 该翻的站被误直连就会打不开，代价不对称。
2. **IP 判据带 `no-resolve`**。只对「请求目标本身就是 IP」的连接生效，
   域名请求直接跳过。这样既兜住长尾，又避免 fake-ip 模式下为匹配规则触发真实解析
   （那会把 DNS 污染风险重新引入判定环节）。
3. **用户规则保持在广告之前**。用户显式写的 `DOMAIN-SUFFIX,x,DIRECT` 不该被
   广告规则抢走；同时仍在内网直连之后，防止配错一条切断局域网。

### 4.3 DNS 侧：一条顶 183 行

```yaml
dns:
  nameserver-policy:
    "rule-set:cn-domain": [223.5.5.5, 119.29.29.29]
```

已实测：`nameserver-policy` 的键支持 `rule-set:<name>`，与本块 `rule-providers`
同名引用，一份清单同时驱动路由和 DNS，不再逐条铺 183 行。

配置体积变化：DNS 段 **−183 行**，规则段 **+2 行**。

### 4.4 为什么这样能绕开「DNS 死锁」

前一版分析指出的死循环是：域名不在清单 → 用境外 DoH 解析 → 拿到海外 CDN IP →
IP 判据失效。本方案下：

- 域名在 `cn-domain` 里 → 命中 `nameserver-policy`，走 223.5.5.5 解析 → 拿国内节点 IP → 直连
- 域名不在清单里但目标是国内 IP → `no-resolve` 的 IP 判据只对「直接访问 IP」
  生效，不参与域名判定 → 不会因为解析错误而误判
- 其余 → `MATCH,PROXY`，与现在一致

也就是说，**没有把「未收录的域名」交给 IP 判据去猜**，而是明确接受它走代理。
这是保守但可解释的行为，误判方向始终是「多绕一跳」而非「打不开」。

---

## 5. 代码改动清单

| # | 文件 | 改动 | 估算 |
|---|---|---|---|
| 1 | `src-tauri/src/cn_direct.rs` | 新增 `ip_cidrs()`；新增 `materialize(dir)` 把两份清单写成 `<dir>/cn-domain.yaml` / `cn-ip.yaml`（yaml `payload:` 格式）；保留 `rules()` 作为 provider 不可用时的回落 | +70 行 |
| 2 | `src-tauri/src/core.rs` `render_config` | 签名加 `rules_dir: Option<&str>`；`Some` 时输出 `rule-providers` + `RULE-SET`，`None` 时走旧内联（单测用 `None`，不改现有 89 个测试） | +40/−10 |
| 3 | `src-tauri/src/core.rs` `render_dns` | `cn_policy` 分支改为输出 `"rule-set:cn-domain": [CN_DNS]` 一行；保留旧展开逻辑在 `rules_dir.is_none()` 时启用 | +8/−6 |
| 4 | `src-tauri/src/core.rs` `core_connect` | 建连前调 `cn_direct::materialize(&app_dir/rules)`（失败只记日志、回落内联，不阻断连接）；`ConnectArgs` 不变 | +12 |
| 5 | `android/.../CnDirect.kt` | 新增 `ipCidrs(context)` 与 `materialize(context, dir)`（assets → `filesDir/antun/rules/`，按 SHA-256 判断是否重写） | +50 |
| 6 | `android/.../CoreConfig.kt` `render` | 加 `rulesDir: String?` 参数；`rules` 段输出 `RULE-SET`；`renderDns` 的 policy 改引用；`null` 时回落旧行为 | +30/−10 |
| 7 | `android/.../CoreVpnService.kt` | 建连与预检前各调一次 `CnDirect.materialize(...)`（`config.yaml` 与 `preflight.yaml` 都要能读到规则） | +6 |
| 8 | `scripts/sync-cn-rules.cjs`（新增） | 维护工具：拉 `cncidr.txt` → 校验 CIDR 语法 → 去重排序 → 写 `assets/cn-ip-cidr.txt`；域名侧只做校验（不自动改，避免误删人工筛选结果） | 新增 120 行 |
| 9 | 测试 | `cn_direct.rs`：CIDR 合法性、不含 0.0.0.0/0、私有段数量上限；`CoreConfigTest.kt`：`render` 产物含 `RULE-SET,cn-domain` 且 `nameserver-policy` 只有 1 条 | +5 例 |

不改动的部分：`NetOptions` / `UserRule` / `userRules.ts` / 前端任何页面。
本次是纯原生配置渲染改动，前端无需发版逻辑变更（但仍需随包更新）。

### 关键片段（落地时按此写）

```rust
// cn_direct.rs 新增
pub fn ip_cidrs() -> Vec<&'static str> {
    RAW_IP.lines().map(str::trim)
        .filter(|s| !s.is_empty() && !s.starts_with('#'))
        .collect()
}

/// 写成 mihomo file-provider 格式；返回是否写入成功
pub fn materialize(dir: &std::path::Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    write_provider(&dir.join("cn-domain.yaml"), "domain", &domains())?;
    write_provider(&dir.join("cn-ip.yaml"), "ipcidr", &ip_cidrs())
}
```

```yaml
# 产物示例 <RULES_DIR>/cn-ip.yaml
payload:
  - '1.1.8.0/24'
  - '1.2.4.0/24'
```

---

## 6. 运行时落盘位置

| 端 | 目录 | 说明 |
|---|---|---|
| 桌面 | `%APPDATA%\com.antun.client\rules\` | 与 `config.yaml`、`mihomo.exe` 同级（`app_dir()`） |
| 安卓 | `filesDir/antun/rules/` | 与 `config.yaml` 同级；卸载即清理 |

首次连接多一次写盘（约 134 KB），之后按内容哈希跳过。预检（`preflight.yaml`）
也要写入同一份，否则预检内核会因缺 provider 起不来。

---

## 7. 体积预算

| 项 | 未压缩 | 安装包内（deflate 后估） |
|---|---|---|
| `cn-direct-domains.txt` 183 → 700 条 | 5.9 KB → 18 KB | +4 KB |
| `cn-ip-cidr.txt` 5,403 条 | +116 KB | +38 KB |
| `cn-domain.yaml` / `cn-ip.yaml`（运行时生成，不打包） | 0 | 0 |
| 配置文本（DNS −183 行 / 规则 +2 行） | −5 KB | — |
| **合计** | **+约 128 KB** | **+约 42 KB** |

对比 Karing 内置 8.17 MiB 规则集、APK 58.06 MiB，本方案体积代价可忽略。

---

## 8. 验证矩阵

| 层 | 手段 | 通过标准 |
|---|---|---|
| 语法 | `mihomo.exe -t -f <生成配置>` | `configuration file test is successful` |
| Rust | `cargo test --lib` | 现有 89 项 + 新增 3 项全过 |
| Kotlin | `./gradlew testDebugUnitTest --tests com.antun.app.CoreConfigTest` | 现有 10 例 + 新增 2 例全过 |
| 清单质量 | `sync-cn-rules.cjs --check` | 无非法 CIDR、无 `0.0.0.0/0`、无通配符、全小写、严格递增 |
| 桌面真机 | 连接后 `core.log` | 出现 `match RULE-SET cn-domain using DIRECT` |
| 电视真机 | 见下方用例表 | 逐项符合 |

真机用例（电视 + 桌面各跑一遍）：

| # | 操作 | 预期 | 观察点 |
|---|---|---|---|
| 1 | 打开 `baidu.com` | 直连、秒开 | 日志 `cn-domain` → DIRECT；DNS 解析走 223.5.5.5 |
| 2 | 打开清单外国内小站（如某地方政务站） | 走代理但能打开 | 日志 `MATCH` → PROXY（**预期行为，不误判**） |
| 3 | 直接访问 `114.114.114.114` | 直连 | 日志 `cn-ip` → DIRECT（验证 `no-resolve` 对 IP 请求生效） |
| 4 | 打开 `github.com` | 走代理 | `MATCH` → PROXY |
| 5 | 断开重连 3 次 | 每次都成功 | 验证 `materialize` 幂等 + 预检不因缺 provider 失败 |
| 6 | 删除 `rules` 目录后连接 | 仍能连上 | 回落内联规则（183 条），不报错 |

用例 6 是回滚路径的验证，必须有。

---

## 9. 分批落地

| 批次 | 内容 | 风险 | 收益 | 验收 |
|---|---|---|---|---|
| **P0** | DNS 改 `rule-set` 引用 + 域名清单 183 → 700 | 低（不引入新判据） | 覆盖主流站，DNS 段瘦身 | 用例 1/4/5 + `mihomo -t` |
| **P1** | 新增 `cn-ip` 判据（`no-resolve`）+ `materialize` | 中（新增 provider 加载路径） | 兜住纯 IP 与长尾 | 用例 2/3/6 |
| **P2**（可选） | 全量 `direct.txt`（10 万条，+2.2 MB）/ `mrs` 压缩 / `UnBan` 分层 | 中 | 覆盖极限 | 单独评估体积 |

建议 P0 与 P1 合并成一版发（改动面小、能一次验完），P2 观察一版再说。

---

## 10. 风险与对策

| # | 风险 | 对策 |
|---|---|---|
| R1 | `rule-provider` 文件缺失 → 内核启动失败 | `materialize` 失败时**不阻断连接**，`render_config` 回落内联 183 条；日志打 `rules fallback inline` |
| R2 | 绝对路径在中文/空格用户名下出问题 | 路径统一走 `PathBuf::join`，YAML 里用单引号包裹；已有 `app_dir()` 处理 |
| R3 | 直连清单误收境外站 → 打不开 | 保留并加强 `must_not_contain_proxy_only_domains` 测试；新增名单必须过该断言 |
| R4 | `no-resolve` 下用户以为「长尾国内站会自动直连」 | 规则页文案明确：IP 判据只对「直接访问 IP」生效，长尾域名请用自定义规则 |
| R5 | 安卓预检配置读不到 provider | 预检与主配置共用同一 `rules` 目录，`materialize` 在两者之前调用 |
| R6 | 旧版本升级后残留旧规则文件 | 文件名带内容哈希或每次覆盖写，不做增量 |

**回滚**：删掉 `rule-providers` 块、`RULE-SET` 两行，恢复 `cn_rules` 内联即可，
不涉及数据迁移，一个 commit 可退。

---

## 11. 需要你拍板的三个点

1. **域名清单规模**：700 条精选（+18 KB）还是直接上 `direct.txt` 全量 10 万条（+2.2 MB）？
   倾向前者：全量里混着大量 CDN 边缘域名，收益不确定，体积代价 10 倍。
2. **IP 判据口径**：`no-resolve` 保守版（只兜纯 IP 访问，零 DNS 成本）还是允许解析版
   （覆盖长尾域名，但每个请求多一次解析、且受 DNS 污染影响）？倾向前者。
3. **内网直连是否一并挪进 provider**：目前 `IP-CIDR 10/8` 等 5 条是硬编码、规则页开关
   关不掉（用户反馈过）。顺手改成 provider 里的一份 `lan.yaml` 就能让开关生效，
   但会多一个文件。要不要一起做？

---

## 12. 实施记录（2026-12-04，已按 P0+P1 落地）

三个拍板点按「全量域名 / 按 Karing 的 IP 判据 / 内网进 provider」执行，实际数据与
方案预估的差异如下。

### 12.1 实际数据量

| 项 | 方案预估 | 实际 | 说明 |
|---|---|---|---|
| 域名 | 700 条 / 18 KB | **110,098 条 / 1,362 KB** | `direct.txt` 11 万条，去掉 `+.` 前缀与单标签项后合并原 183 条精选 |
| IP 段 | 5,403 条 / 116 KB | **5,402 条 / 85 KB** | 含 IPv6；`/8` 及更宽的段已丢弃 |
| 运行时 provider | — | 2,221 KB + 116 KB + 0.2 KB | 落盘到 `<home>/rules/`，内容不变则跳过重写 |

单标签项（`wang` / `top` / `baidu` / `alibaba` 等 46 条）**全部剔除**：这些要么是内网
主机名，要么是通用顶级域，全后缀直连会把境外站一起放开。`cn` 单独保留 —— `.cn` 必须
国内实名备案，一条 `+.cn` 就覆盖了 `gov.cn` / `edu.cn` 与所有地方站（这两个恰恰是
11 万条清单里没有的）。

### 12.2 方案外发现：SAFE_PATHS 限制

mihomo 对 `file` 类型的 rule-provider 做了路径白名单：**provider 文件必须在内核
home（`-d`）之内**，否则直接拒绝加载：

```
path is not subpath of home directory or SAFE_PATHS: C:/.../rules/cn-ip.yaml
```

桌面端此前启动内核只传 `-f config.yaml`、**没传 `-d`**，home 落到进程 cwd，规则目录
必然被拒。修法：

- 启动与 `-t` 校验都加 `-d <app_dir>`，规则落到 `<app_dir>/rules/`
- 安卓端 `NativeCore.init(filesDir)` 已把 home 指到 filesDir，规则放
  `filesDir/antun/rules/` 即可

### 12.3 降级策略修正

方案里写的是「provider 落盘失败 → 回落内联 183 条」。实际清单已是 11 万条，内联会让
配置涨到 2 MB，反而更危险。改为：

- 落盘失败 → 只保留硬编码内网段（5 条），**不带国内判据**，全走 `MATCH,PROXY`
- 记一条 `[antun] 规则集落盘失败` 日志
- 连接不中断（磁盘满时让用户连不上，比绕代理更糟）

### 12.4 验证结果

| 项 | 结果 |
|---|---|
| `cargo test --lib` | **91 passed**（cn_direct 由 3 例扩为 5 例） |
| `CoreConfigTest` | **12 passed**（新增 2：规则集模式、回落模式） |
| 真实内核加载 | `ruleCount` 110,098 / 5,402 / 6，三份全部就绪 |
| 匹配行为 | `baidu.com` → `RuleSet/cn-domain` → DIRECT；`114.114.114.114` → `RuleSet/cn-ip` → DIRECT；清单外域名（hosts 指向国内 IP）→ `RuleSet/cn-ip` → DIRECT；`github.com` → `Match` → PROXY |
| `mihomo -t` | 桌面与安卓两份渲染产物均 `test is successful` |
| 整机实测 | **未执行** —— 电视（192.168.3.15）全程离线；本机 DNS 全断（系统 DNS 与 223.5.5.5 / 119.29.29.29 均超时） |

### 12.5 遗留

- 电视上线后补：规则页加一条 `DOMAIN-SUFFIX` 直连 → 重连 → 看 `core.log` 是否出现
  对应 `RULE-SET` 命中；再访问一个清单外国内站确认走 `cn-ip`。
- `nameserver-policy` 引用规则集的解析路径未在真机验证（本机 DNS 不通）。
- 加载 11 万条 provider 的耗时未精确测量（启动到 `ruleCount` 就绪约数百毫秒，异步加载，
  不影响端口监听）。

## 13. P2 结论（2026-12-04，1.9.38）

### 13.1 mrs 压缩：不做

`mihomo convert-ruleset` 其实可用（虽然没列在 `--help` 里），但实测发现一个会静默出事的
语义差异：**mrs 里的裸域名是 exact 匹配，不是后缀匹配**。

```
baidu.com:443        match RuleSet(cn-domain) using DIRECT   ← 命中
www.baidu.com:443    match Match using DIRECT                ← 子域漏了
```

补 `+.` 前缀后语义才正确，但体积和内存都不划算：

| 方案 | mrs 文件 | 规则集内存增量 |
|---|---|---|
| 现状 yaml（`+.` 后缀） | —（zip 内 465 KB） | +6.9 MB |
| mrs 裸域名 | 387,587 | +3.4 MB（但子域全漏，不可用） |
| mrs + `+.` 前缀 | 530,860 | +5.8 MB |

语义正确的版本比 yaml 还大 65 KB，只省 1.1 MB 内存，且是内核私有二进制格式（内核升级改
格式就会全线连不上）。**结论：保持 yaml。**

### 13.2 强制代理层：已补（才是 P2 真正缺的东西）

对照 Karing / ACL4SSR 的分层：拦截（BanAD）、本地（LAN）、直连（ChinaDomain + ChinaIp）
都有，独缺**强制代理**（ProxyGFWlist）。

缺失导致的真实故障：`cn-ip` 不带 `no-resolve`，允许对域名做一次真实解析；被墙域名只要解析
落在国内 CDN 的 IP 段上，就会被 IP 判据抢先判成直连 —— 打不开、不报错、日志里只看到
「直连失败」。

顺序改为：

```
内网 → 用户规则 → 广告拦截 → 强制代理 → 国内 IP → 国内域名 → 兜底
```

清单为 `assets/cn-proxy-domains.txt`（Loyalsoldier gfw.txt，4,487 条），只在
`bypass-mainland` 注入。

**两个清单的重叠项刻意不剔除**（36 条完全重叠、26 条父域重叠）。这些恰恰是「被墙但被
direct 清单误收」的域名，靠 proxy 层排在前覆盖直连误判，比剔掉更正确。

**一处清单缺口已补**：gfw.txt 只列了 `recaptcha.net` 的 4 个子域，根域被 direct 清单收着，
`www.recaptcha.net` 照样走直连。在 `sync-cn-rules.cjs` 的 `EXTRA_PROXY` 里按父域补齐
`recaptcha.net` / `play-analytics.com` / `jiepang.com`（逐个注明理由）。

实测（MuMu / Android 12）：五份规则集全部加载（proxy 4,487）；`www.bloomberg.cn`
（本会被 `+.cn` 判直连）→ `RuleSet proxy → 代理`；`www.baidu.com` → `cn-domain → 直连`；
国内 IP 未误伤。包体 +24 KB。

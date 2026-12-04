//! 内置「国内分流」清单：域名 + IP 段。
//!
//! 清单本体在 `android/app/src/main/assets/`，桌面端（本文件）`include_str!` 内联、
//! Android 端（`CnDirect.kt`）读 assets —— **两端共用同一份**。广告拦截清单当初就是
//! 因为两端各写一份才走散的（见 `adblock.rs` 头部注释），这里沿用同一套做法。
//!
//! 为什么不用 GEOSITE / GEOIP：
//!   `geosite.dat` / `geoip.metadb` 要联网下载。`geo-auto-update: false` 只关定期更新，
//!   **挡不住首次下载** —— 实测内核遇 GEOIP/GEOSITE 规则会自己拉 8 MB 的库，
//!   墙内弱网下就是「点了连接起不来」。静态清单随安装包分发，离线可用。
//!
//! 为什么落盘成 rule-provider 而不是内联进 rules：
//!   11 万条域名逐条内联会让配置文件涨到 2 MB 以上，每次启停都要重新解析；
//!   而且同一份清单还要喂给 `dns.nameserver-policy`，内联就得铺 11 万行。
//!   provider 形式下规则段只留两行 `RULE-SET`、DNS 段只留一行 `rule-set:` 引用。
//!
//! 清单规模（`scripts/sync-cn-rules.cjs` 生成）：
//!   直连域名约 11 万条（Loyalsoldier direct.txt，已剔除单标签项，`cn` 单独保留）
//!   直连 IP 段约 5400 条（同仓库 cncidr.txt，含 IPv6；/8 及更宽的段已丢弃）
//!   强制代理域名约 4500 条（同仓库 gfw.txt，被墙域名）

use std::io::Write;
use std::path::Path;
use std::sync::OnceLock;

const RAW_DOMAIN: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../android/app/src/main/assets/cn-direct-domains.txt"
));
const RAW_IP: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../android/app/src/main/assets/cn-ip-cidr.txt"
));
const RAW_PROXY: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../android/app/src/main/assets/cn-proxy-domains.txt"
));

/// 内网直连（与安卓 `CoreConfig` 的 `LAN_RULES` 同口径）。
///
/// 做成规则集而不是硬编码：规则页的开关此前对这几条完全无效（改了也没用），
/// 因为它们是写死在渲染函数里的。`behavior: classical` 允许 IP 段与域名混排，
/// 一条 `RULE-SET,lan,DIRECT` 就能带走全部。
pub const LAN_RULES: [&str; 7] = [
    "IP-CIDR,10.0.0.0/8,no-resolve",
    "IP-CIDR,172.16.0.0/12,no-resolve",
    "IP-CIDR,192.168.0.0/16,no-resolve",
    "IP-CIDR,100.64.0.0/10,no-resolve",
    "IP-CIDR,127.0.0.0/8,no-resolve",
    // 组播：TUN 的 0.0.0.0/0 把组播也接走了，而投屏/设备发现走的就是组播
    // （SSDP 239.255.255.250:1900、mDNS 224.0.0.251:5353），不排除就会落到
    // MATCH 走代理 —— 表现为「能看到局域网里的设备但投放失败」。
    // /4 已覆盖 224.0.0.0 – 239.255.255.255，不必再单列 239.0.0.0/8。
    "IP-CIDR,224.0.0.0/4,no-resolve",
    "DOMAIN-SUFFIX,local",
];

fn parse(raw: &'static str) -> Vec<&'static str> {
    let mut v: Vec<&'static str> = raw
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.starts_with('#'))
        .collect();
    v.sort_unstable();
    v.dedup();
    v
}

static DOMAINS: OnceLock<Vec<&'static str>> = OnceLock::new();
static IPS: OnceLock<Vec<&'static str>> = OnceLock::new();
static PROXIES: OnceLock<Vec<&'static str>> = OnceLock::new();

/// 直连域名清单（已排序去重）。11 万条排序只做一次，之后直接复用。
pub fn domains() -> &'static [&'static str] {
    DOMAINS.get_or_init(|| parse(RAW_DOMAIN))
}

/// 国内 IP 段清单（已排序去重，含 IPv6）
pub fn ip_cidrs() -> &'static [&'static str] {
    IPS.get_or_init(|| parse(RAW_IP))
}

/// 强制代理域名清单（被墙，已排序去重）。
///
/// 单独一层放在 `cn-ip` / `cn-domain` **之前**：国内 IP 判据允许对域名做真实解析，
/// 被墙域名一旦解析到国内 CDN 的 IP 段就会被抢先判成直连 —— 打不开且不报错。
/// 这一层把它们提前截走。清单与直连清单有几十条重叠，靠顺序覆盖，不做剔除。
pub fn proxy_domains() -> &'static [&'static str] {
    PROXIES.get_or_init(|| parse(RAW_PROXY))
}

/// 强制代理规则集引用行。与直连判据分开导出，便于渲染层保证顺序。
pub fn proxy_rule() -> &'static str {
    "  - RULE-SET,proxy,PROXY\n"
}

fn provider_body(items: impl Iterator<Item = String>) -> String {
    let mut s = String::with_capacity(1 << 21);
    s.push_str("payload:\n");
    for it in items {
        s.push_str("  - '");
        s.push_str(&it);
        s.push_str("'\n");
    }
    s
}

/// 内容没变就不重写：域名清单 1.4 MB，每次连接都写一遍没必要。
/// 长度相同即视为未变 —— 清单只在版本升级时变化，大小几乎不可能恰好相同。
fn write_provider(path: &Path, body: &str) -> std::io::Result<()> {
    if let Ok(meta) = std::fs::metadata(path) {
        if meta.len() == body.len() as u64 {
            return Ok(());
        }
    }
    // 先写临时文件再 rename：避免内核正好读到半截规则集
    let tmp = path.with_extension("yaml.tmp");
    {
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(body.as_bytes())?;
        f.sync_all()?;
    }
    std::fs::rename(&tmp, path)
}

/// 把四份规则集写到 `dir`，返回内核配置里该引用的目录（已统一成正斜杠）。
///
/// 失败时返回 Err 由调用方降级（不带国内规则，全走代理），**不阻断连接**：
/// 写盘失败的正常场景是磁盘满，这时让用户连不上比绕代理更糟。
pub fn materialize(dir: &Path) -> std::io::Result<String> {
    std::fs::create_dir_all(dir)?;
    write_provider(
        &dir.join("proxy.yaml"),
        &provider_body(proxy_domains().iter().map(|d| format!("+.{d}"))),
    )?;
    write_provider(
        &dir.join("cn-domain.yaml"),
        &provider_body(domains().iter().map(|d| format!("+.{d}"))),
    )?;
    write_provider(
        &dir.join("cn-ip.yaml"),
        &provider_body(ip_cidrs().iter().map(|s| s.to_string())),
    )?;
    write_provider(
        &dir.join("lan.yaml"),
        &provider_body(LAN_RULES.iter().map(|s| s.to_string())),
    )?;
    Ok(dir.to_string_lossy().replace('\\', "/"))
}

/// 规则页展示用：条数 + 前几条样例
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CnDirectInfo {
    pub count: usize,
    pub ip_count: usize,
    /// 强制代理（被墙）域名条数
    pub proxy_count: usize,
    pub samples: Vec<String>,
}

#[tauri::command]
pub fn cn_direct_info() -> CnDirectInfo {
    let all = domains();
    CnDirectInfo {
        count: all.len(),
        ip_count: ip_cidrs().len(),
        proxy_count: proxy_domains().len(),
        samples: all.iter().take(6).map(|s| s.to_string()).collect(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn domain_list_is_normalised() {
        let all = domains();
        assert!(all.len() > 10_000, "清单太短（{} 条），像是读错文件了", all.len());
        for d in all {
            assert!(!d.contains(' '), "域名里不该有空格: {d}");
            assert!(!d.contains('*'), "DOMAIN-SUFFIX 不需要通配符: {d}");
            assert_eq!(d.to_ascii_lowercase(), *d, "清单必须全小写: {d}");
        }
        // 排序去重后必须严格递增
        assert!(all.windows(2).all(|w| w[0] < w[1]), "排序去重没生效");
    }

    #[test]
    fn must_not_contain_proxy_only_domains() {
        // 这几个必须走代理，混进直连清单会造成「该翻的翻不出去」
        for bad in ["github.com", "google.com", "x.com", "steamcommunity.com"] {
            assert!(!domains().contains(&bad), "{bad} 不能出现在直连清单里");
        }
    }

    #[test]
    fn tld_shortcuts_are_dropped_except_cn() {
        // 单标签项（wang / top / baidu 之类）一律剔除，否则整个 TLD 被放开
        for bad in ["wang", "top", "xyz", "baidu", "alibaba"] {
            assert!(!domains().contains(&bad), "{bad} 是单标签项，不该保留");
        }
        // cn 例外：.cn 必须国内实名备案，一条覆盖 gov.cn / edu.cn 与地方站
        assert!(domains().contains(&"cn"), "cn 应当保留");
    }

    #[test]
    fn ip_cidrs_are_valid() {
        let all = ip_cidrs();
        assert!(all.len() > 1_000, "IP 段太少（{} 条）", all.len());
        let mut v4 = 0;
        let mut v6 = 0;
        for c in all {
            let (addr, bits) = c.split_once('/').expect("缺少前缀长度");
            let bits: u32 = bits.parse().expect("前缀长度不是数字");
            if addr.contains(':') {
                assert!((16..=128).contains(&bits), "IPv6 前缀越界: {c}");
                v6 += 1;
            } else {
                assert!((9..=32).contains(&bits), "IPv4 前缀越界: {c}");
                assert_eq!(addr.split('.').count(), 4, "IPv4 段数不对: {c}");
                v4 += 1;
            }
        }
        assert!(v4 > 1_000 && v6 > 1_000, "v4={v4} v6={v6}，分布异常");
        // 0.0.0.0/0 会把整机流量钉在直连，必须不存在
        assert!(!all.contains(&"0.0.0.0/0"));
    }

    #[test]
    fn proxy_list_is_sane() {
        let all = proxy_domains();
        assert!(all.len() > 500, "强制代理清单太短（{} 条）", all.len());
        for d in all {
            assert!(!d.contains(' '), "域名里不该有空格: {d}");
            assert!(!d.contains('*'), "规则集不需要通配符: {d}");
            assert_eq!(d.to_ascii_lowercase(), *d, "清单必须全小写: {d}");
        }
        assert!(all.windows(2).all(|w| w[0] < w[1]), "排序去重没生效");
        // 单标签项绝不能进这一层：`+.cn` 会把整个 .cn 推去代理
        for d in all {
            assert!(d.contains('.'), "单标签项不能进强制代理层: {d}");
        }
        // 这几个必须被强制代理，否则「该翻的翻不出去」
        for want in ["google.com", "github.com", "youtube.com"] {
            assert!(all.contains(&want), "{want} 应当在强制代理清单里");
        }
    }

    #[test]
    fn proxy_layer_overrides_direct_on_overlap() {
        // 两个清单存在刻意保留的重叠项（被墙但被 direct 清单误收，如 recaptcha.net）。
        // 能不能纠正取决于渲染顺序 —— 由 core.rs 的规则顺序测试保证，这里只确认
        // 重叠确实存在，避免有人「顺手」把它们剔掉后语义悄悄变了。
        let overlap = proxy_domains()
            .iter()
            .filter(|d| domains().contains(d))
            .count();
        assert!(overlap > 0, "重叠项应刻意保留（当前 {} 条）", overlap);
    }

    #[test]
    fn materialize_writes_providers_and_is_idempotent() {
        let dir = std::env::temp_dir().join(format!("antun-rules-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let path = materialize(&dir).expect("落盘失败");
        assert!(path.contains('/'), "路径应已归一化成正斜杠");

        let dom = std::fs::read_to_string(dir.join("cn-domain.yaml")).unwrap();
        assert!(dom.starts_with("payload:\n"));
        assert!(dom.contains("  - '+.baidu.com'\n"), "域名应带 +. 前缀");
        // 11 万条不能漏掉最后一条
        assert_eq!(dom.lines().count(), domains().len() + 1);

        let ip = std::fs::read_to_string(dir.join("cn-ip.yaml")).unwrap();
        assert!(ip.contains("  - '1.1.8.0/24'\n"));
        assert_eq!(ip.lines().count(), ip_cidrs().len() + 1);

        let lan = std::fs::read_to_string(dir.join("lan.yaml")).unwrap();
        assert!(lan.contains("  - 'IP-CIDR,10.0.0.0/8,no-resolve'\n"));
        // 组播必须留在内网层：投屏的设备发现（SSDP/mDNS）走组播，漏了就会
        // 落到 MATCH 走代理，表现为「能在局域网里看到设备但投放失败」。
        assert!(
            lan.contains("  - 'IP-CIDR,224.0.0.0/4,no-resolve'\n"),
            "内网层缺组播段，投屏设备发现会被 MATCH 带走"
        );
        assert!(lan.contains("  - 'DOMAIN-SUFFIX,local'\n"));
        assert_eq!(lan.lines().count(), LAN_RULES.len() + 1);

        let prox = std::fs::read_to_string(dir.join("proxy.yaml")).unwrap();
        assert!(prox.starts_with("payload:\n"));
        assert!(prox.contains("  - '+.google.com'\n"), "强制代理域名应带 +. 前缀");
        assert_eq!(prox.lines().count(), proxy_domains().len() + 1);

        // 第二次调用内容一致（走「大小相同就跳过」分支），不应留下 tmp
        materialize(&dir).expect("二次落盘失败");
        assert!(!dir.join("cn-domain.yaml.tmp").exists());

        let _ = std::fs::remove_dir_all(&dir);
    }
}

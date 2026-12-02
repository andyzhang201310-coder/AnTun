//! 内置「国内站点直连」域名清单（`DOMAIN-SUFFIX → DIRECT`）。
//!
//! 清单本体在 `android/app/src/main/assets/cn-direct-domains.txt`，由桌面端（本文件）
//! 与 Android 端（`CnDirect.kt` / `CoreConfig.kt`）共用同一份 —— 广告拦截清单当初就是
//! 因为两端各写一份才走散的（见 adblock.rs 头部注释），这里直接沿用同一套做法。
//!
//! 为什么不用 GEOSITE / GEOIP：
//!   核心按需下载、离线可用是项目前提。geosite.dat / geoip.metadb 要从 GitHub 拉，
//!   墙内首次连接拉不下来时内核会直接起不来，规则页的「国内直连」就变成
//!   「一开就连不上」。静态清单写进安装包，核心启动即可用。
//!
//! 代价是覆盖不到长尾小站：清单外的站点仍按 `MATCH` 走代理。
//! 需要补的域名由用户在「自定义规则」里加 `DOMAIN-SUFFIX,...,DIRECT`。

/// 清单在编译期内联：桌面端单文件分发，不依赖运行时读盘。
const RAW: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../android/app/src/main/assets/cn-direct-domains.txt"
));

/// 解析清单：跳过空行与 `#` 注释，排序去重。
pub fn domains() -> Vec<&'static str> {
    let mut v: Vec<&'static str> = Vec::new();
    for line in RAW.lines() {
        let s = line.trim();
        if s.is_empty() || s.starts_with('#') {
            continue;
        }
        v.push(s);
    }
    v.sort_unstable();
    v.dedup();
    v
}

/// 渲染成 mihomo 规则行（每行自带两空格缩进和换行，直接拼进 rules 段）
pub fn rules() -> String {
    let mut s = String::new();
    for d in domains() {
        s.push_str(&format!("  - DOMAIN-SUFFIX,{},DIRECT\n", d));
    }
    s
}

/// 规则页展示用：条数 + 前几条样例
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CnDirectInfo {
    pub count: usize,
    pub samples: Vec<String>,
}

#[tauri::command]
pub fn cn_direct_info() -> CnDirectInfo {
    let all = domains();
    CnDirectInfo {
        count: all.len(),
        samples: all.iter().take(6).map(|s| s.to_string()).collect(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn list_is_non_empty_and_normalised() {
        let all = domains();
        assert!(all.len() > 100, "清单太短（{} 条），像是读错文件了", all.len());
        for d in &all {
            assert!(!d.contains(' '), "域名里不该有空格: {d}");
            assert!(!d.contains('*'), "DOMAIN-SUFFIX 不需要通配符: {d}");
            assert_eq!(d.to_ascii_lowercase(), *d, "清单必须全小写: {d}");
        }
        // 顺序去重后必须严格递增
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
    fn rules_are_domain_suffix_direct() {
        let r = rules();
        assert!(r.contains("  - DOMAIN-SUFFIX,baidu.com,DIRECT\n"));
        assert!(r.lines().all(|l| l.starts_with("  - DOMAIN-SUFFIX,") && l.ends_with(",DIRECT")));
    }
}

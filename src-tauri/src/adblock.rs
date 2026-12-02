//! 内置广告 / 追踪域名清单（`DOMAIN-SUFFIX → REJECT`）。
//!
//! **清单本体在 `android/app/src/main/assets/adblock-domains.txt`**，由桌面端（本文件）
//! 与 Android 端（`CoreConfig.kt`）共用同一份：Android 的 mihomo 配置是 Kotlin 拼的，
//! 之前只把这个清单写进了 Rust，结果「广告拦截」开关在安卓上一直是个摆设 ——
//! 配置里只有 `MATCH,PROXY`。现在两端读同一个文件，不会再各写一份走散。
//!
//! 为什么用内置静态清单而不是 rule-provider：本项目的前提是核心按需下载、离线可用。
//! 远程 mrs/srs 规则集要联网拉取，首次连接或断网时会失败（内核甚至直接起不来），
//! 还会拖动启动耗时；静态清单写进配置，核心启动即可用，没有额外网络依赖。
//!
//! 选词原则（清单文件头也写了一份）：
//!  - 只收「纯广告 / 纯追踪」的域名，不收内容分发（CDN、图床、视频），否则会把页面打死；
//!  - 不收登录取数这类一旦拦掉就会导致站点功能坏掉的域名；
//!  - googlevideo.com / ytimg.com / gstatic.com 这类内容域名绝对不能进。

/// 清单文件在编译期内联：桌面端单文件分发，不依赖运行时读盘。
const RAW: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../android/app/src/main/assets/adblock-domains.txt"
));

/// 解析清单：跳过空行与 `#` 注释，排序去重后返回。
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

/// 渲染成 mihomo 规则行（每行自带两空格缩进和换行，方便直接拼进模板）
pub fn rules() -> String {
    let mut s = String::new();
    for d in domains() {
        s.push_str(&format!("  - DOMAIN-SUFFIX,{},REJECT\n", d));
    }
    s
}

/// 规则页展示用：条数 + 前几条样例
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AdBlockInfo {
    pub count: usize,
    pub samples: Vec<String>,
}

#[tauri::command]
pub fn ad_block_info() -> AdBlockInfo {
    let all = domains();
    AdBlockInfo {
        count: all.len(),
        samples: all.iter().take(6).map(|s| s.to_string()).collect(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn list_is_sane() {
        let all = domains();
        assert!(all.len() > 120, "广告域名清单过少: {}", all.len());
        for d in &all {
            assert!(!d.is_empty(), "空域名");
            assert!(!d.starts_with('.'), "不要带前导点: {d}");
            assert!(!d.contains('/'), "只写域名不写路径: {d}");
            assert!(!d.contains(',') && !d.contains(' '), "非法字符: {d}");
            assert_eq!(*d, d.to_lowercase(), "必须小写: {d}");
            // 内容 CDN / 视频域名一旦拦掉会直接把页面打死，这里做一道兜底检查
            for bad in [
                "googlevideo.com", "ytimg.com", "gstatic.com", "cloudflare.com", "qq.com",
                "youtube.com", "youtubei.googleapis.com",
            ] {
                assert_ne!(*d, bad, "不能拦截内容域名: {d}");
            }
        }
    }

    #[test]
    fn rules_are_valid_mihomo_lines() {
        let r = rules();
        let first = r.lines().next().unwrap();
        assert!(first.starts_with("  - DOMAIN-SUFFIX,"), "{first}");
        assert!(first.ends_with(",REJECT"), "{first}");
        assert_eq!(r.lines().count(), domains().len());
    }

    #[test]
    fn info_matches_rules() {
        let info = ad_block_info();
        assert_eq!(info.count, domains().len());
        assert_eq!(info.samples.len(), 6);
    }

    /// 清单里必须真的收着电视广告链路，否则「拦电视端广告」这条需求等于没做
    #[test]
    fn covers_tv_ad_chain() {
        let all = domains();
        for must in ["doubleclick.net", "imasdk.googleapis.com", "freewheel.tv", "springserve.com"] {
            assert!(all.contains(&must), "清单缺少电视广告链路域名: {must}");
        }
    }
}

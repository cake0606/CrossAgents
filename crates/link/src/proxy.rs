//! Desktop sidecar only. Each GUI reconnect spawns a fresh process, so a proxy
//! enabled after login is picked up without changing the GUI or local node's env.
use url::{Host, Url};

pub fn relay_proxy(custom_relay: Option<&str>) -> Option<String> {
    if custom_relay
        .and_then(|s| Url::parse(s).ok())
        .is_some_and(|u| loopback(&u))
    {
        // Don't introduce an automatic proxy for a locally hosted relay.
        return None;
    }
    select(|name| std::env::var(name).ok(), system, local_fallback)
}

fn select(
    env: impl Fn(&str) -> Option<String>,
    system: impl FnOnce() -> Option<Url>,
    fallback: impl FnOnce() -> Option<Url>,
) -> Option<String> {
    // Keep iroh's handling of explicit HTTP(S) proxy URLs (including CGI)
    // rather than replacing them with a desktop setting.
    for key in ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy"] {
        if env(key).is_some_and(|v| !v.trim().is_empty()) {
            return None;
        }
    }
    for key in ["ALL_PROXY", "all_proxy"] {
        if let Some(value) = env(key).filter(|v| !v.trim().is_empty()) {
            return http_proxy(&value).map(Into::into);
        }
    }
    system().or_else(fallback).map(Into::into)
}

fn http_proxy(value: &str) -> Option<Url> {
    let value = value.trim();
    let url = if value.contains("://") {
        Url::parse(value)
    } else {
        Url::parse(&format!("http://{value}"))
    }
    .ok()?;
    (matches!(url.scheme(), "http" | "https")
        && url.host().is_some()
        && url.port() != Some(0)
        && url.path() == "/"
        && url.query().is_none()
        && url.fragment().is_none())
    .then_some(url)
}

fn loopback(url: &Url) -> bool {
    match url.host() {
        Some(Host::Ipv4(ip)) => ip.is_loopback(),
        Some(Host::Ipv6(ip)) => ip.is_loopback(),
        Some(Host::Domain(name)) => name.trim_end_matches('.') == "localhost",
        None => false,
    }
}

#[cfg(any(windows, test))]
fn windows_proxy(enabled: u32, server: &str) -> Option<Url> {
    if enabled != 1 {
        return None;
    }
    if !server.contains('=') {
        return http_proxy(server);
    }
    // "https=" selects the proxy for HTTPS destinations, not TLS to the proxy.
    ["https", "http"].into_iter().find_map(|protocol| {
        server.split(';').find_map(|entry| {
            let (key, value) = entry.split_once('=')?;
            key.trim()
                .eq_ignore_ascii_case(protocol)
                .then(|| http_proxy(value))
                .flatten()
        })
    })
}

#[cfg(windows)]
fn system() -> Option<Url> {
    let settings = windows_registry::CURRENT_USER
        .open(r"Software\Microsoft\Windows\CurrentVersion\Internet Settings")
        .ok()?;
    windows_proxy(
        settings.get_u32("ProxyEnable").ok()?,
        &settings.get_string("ProxyServer").ok()?,
    )
}

#[cfg(any(target_os = "macos", test))]
fn mac_proxy(text: &str) -> Option<Url> {
    let get = |key: &str| {
        text.lines().find_map(|line| {
            let (name, value) = line.split_once(':')?;
            (name.trim() == key).then(|| value.trim())
        })
    };
    ["HTTPS", "HTTP"].into_iter().find_map(|protocol| {
        if get(&format!("{protocol}Enable"))? != "1" {
            return None;
        }
        let host = get(&format!("{protocol}Proxy"))?;
        let port = get(&format!("{protocol}Port"))?.parse::<u16>().ok()?;
        http_proxy(&format!("http://{host}:{port}"))
    })
}

#[cfg(target_os = "macos")]
fn system() -> Option<Url> {
    let output = std::process::Command::new("/usr/sbin/scutil")
        .arg("--proxy")
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    mac_proxy(&String::from_utf8_lossy(&output.stdout))
}

#[cfg(not(any(target_os = "macos", windows)))]
fn system() -> Option<Url> {
    None
}

// Opt-in, per-install fallback for Windows users running a local proxy without
// turning on the system-wide switch. Never infer consent from a stale ProxyServer.
#[cfg(any(windows, test))]
fn local_proxy(raw: &str) -> Option<Url> {
    let url = http_proxy(raw)?;
    (loopback(&url) && url.username().is_empty() && url.password().is_none()).then_some(url)
}

#[cfg(windows)]
fn local_fallback() -> Option<Url> {
    let path = std::env::current_exe()
        .ok()?
        .with_file_name("crossagents-link.proxy");
    local_proxy(&std::fs::read_to_string(path).ok()?)
}

#[cfg(not(windows))]
fn local_fallback() -> Option<Url> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_switch_and_protocol_map() {
        assert!(windows_proxy(0, "127.0.0.1:9876").is_none());
        assert!(windows_proxy(1, "socks=localhost:1080").is_none());
        assert!(windows_proxy(1, "socks5://localhost:1080").is_none());
        assert!(windows_proxy(1, "localhost:0").is_none());
        assert_eq!(
            windows_proxy(1, " http=one:81; HTTPS = localhost:82 ;socks=two:83")
                .unwrap()
                .as_str(),
            "http://localhost:82/"
        );
        assert_eq!(windows_proxy(1, "http=[::1]:84").unwrap().port(), Some(84));
    }

    #[test]
    fn explicit_settings_preempt_desktop_and_fallback() {
        for key in ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy"] {
            assert_eq!(
                select(
                    |k| (k == key).then(|| "http://example.org:88".into()),
                    || panic!(),
                    || panic!()
                ),
                None
            );
        }
        assert_eq!(
            select(
                |k| (k == "ALL_PROXY").then(|| "proxy:89".into()),
                || panic!(),
                || panic!()
            )
            .as_deref(),
            Some("http://proxy:89/")
        );
    }

    #[test]
    fn next_attempt_reads_late_system_settings_again() {
        for (enabled, port) in [(0, None), (1, Some(91)), (1, Some(92)), (0, None)] {
            let choice = select(
                |_| None,
                || windows_proxy(enabled, &format!("127.0.0.1:{}", port.unwrap_or(91))),
                || None,
            );
            assert_eq!(choice.and_then(|s| Url::parse(&s).unwrap().port()), port);
        }
        assert_eq!(
            select(|_| None, || windows_proxy(1, "proxy:90"), || panic!()).as_deref(),
            Some("http://proxy:90/")
        );
    }

    #[test]
    fn fallback_is_local_only() {
        for invalid in [
            "http://other.example:88",
            "user:pass@localhost:99",
            "127.0.0.1:123/path",
            "",
        ] {
            assert!(local_proxy(invalid).is_none());
        }
        assert_eq!(
            select(|_| None, || None, || local_proxy("127.0.0.1:91\n")).as_deref(),
            Some("http://127.0.0.1:91/")
        );
        assert_eq!(relay_proxy(Some("https://[::1]:9999/")), None);
    }

    #[test]
    fn mac_prefers_secure_web_proxy() {
        let sample = "HTTPEnable : 1\nHTTPProxy : localhost\nHTTPPort : 80\nHTTPSEnable : 1\nHTTPSProxy : localhost\nHTTPSPort : 81";
        assert_eq!(mac_proxy(sample).unwrap().port(), Some(81));
        assert!(mac_proxy("HTTPEnable : 0\nHTTPProxy : localhost\nHTTPPort : 80").is_none());
    }
}

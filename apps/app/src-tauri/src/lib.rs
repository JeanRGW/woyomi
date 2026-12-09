mod aes128;
mod segments;

use reqwest::dns::{Addrs, Name, Resolve, Resolving};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::io::{Read, Seek};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use tauri::Manager;
use tokio::io::AsyncWriteExt;
use tokio::sync::{oneshot, watch, Mutex};

const MAIN_WEBVIEW_LABEL: &str = "main";

fn is_private_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, _, _] = ip.octets();
    a == 0 // 0.0.0.0/8
        || a == 10 // 10.0.0.0/8
        || (a == 100 && (64..=127).contains(&b)) // 100.64.0.0/10 (CGNAT / Tailscale)
        || a == 127 // 127.0.0.0/8 (loopback)
        || (a == 169 && b == 254) // 169.254.0.0/16 (link-local / cloud metadata)
        || (a == 172 && (16..=31).contains(&b)) // 172.16.0.0/12
        || (a == 192 && b == 168) // 192.168.0.0/16
        || (a == 198 && (b == 18 || b == 19)) // 198.18.0.0/15
        || a >= 224 // multicast (224.0.0.0/4) + reserved/broadcast (240.0.0.0/4)
}

fn is_private_ipv6(ip: Ipv6Addr) -> bool {
    if ip.is_unspecified() || ip.is_loopback() || ip.is_multicast() {
        return true;
    }
    let segs = ip.segments();
    // Conservatively block all ::ffff:0:0/96 IPv4-mapped addresses.
    if segs[0..5] == [0, 0, 0, 0, 0] && segs[5] == 0xffff {
        return true;
    }
    // Unique-local fc00::/7 or link-local fe80::/10
    if (segs[0] & 0xfe00) == 0xfc00 || (segs[0] & 0xffc0) == 0xfe80 {
        return true;
    }
    // Local-use NAT64 64:ff9b:1::/48
    if segs[0] == 0x0064 && segs[1] == 0xff9b && segs[2] == 0x0001 {
        return true;
    }
    // Well-known NAT64 64:ff9b::/96 embeds an IPv4 in the final 32 bits
    if segs[0] == 0x0064 && segs[1] == 0xff9b && segs[2..6] == [0, 0, 0, 0] {
        let embedded = Ipv4Addr::new(
            (segs[6] >> 8) as u8,
            (segs[6] & 0xff) as u8,
            (segs[7] >> 8) as u8,
            (segs[7] & 0xff) as u8,
        );
        return is_private_ipv4(embedded);
    }
    false
}

fn is_private_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_private_ipv4(v4),
        IpAddr::V6(v6) => is_private_ipv6(v6),
    }
}

fn is_private_host(host: &str) -> bool {
    let bare = host
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if bare.is_empty() || bare == "localhost" || bare.ends_with(".localhost") {
        return true;
    }
    let ip_candidate = bare.split('%').next().unwrap_or(&bare);
    if let Ok(ip) = IpAddr::from_str(ip_candidate) {
        return is_private_ip(ip);
    }
    false
}

fn is_private_url(url: &url::Url) -> bool {
    url.host_str().map(is_private_host).unwrap_or(true)
}

fn validate_target_url(raw: &str, allow_private: bool) -> Result<reqwest::Url, String> {
    let target = reqwest::Url::parse(raw).map_err(|e| format!("invalid url: {e}"))?;
    if !matches!(target.scheme(), "http" | "https") {
        return Err("url must use http or https".to_string());
    }
    if !allow_private && is_private_url(&target) {
        return Err("private targets are not allowed".to_string());
    }
    Ok(target)
}

/// Custom DNS resolver for untrusted plugin traffic: validates every resolved
/// IP against `is_private_ip` and pins those exact addresses to prevent DNS
/// rebinding to loopback/LAN/metadata services.
struct PublicDnsResolver;

impl Resolve for PublicDnsResolver {
    fn resolve(&self, name: Name) -> Resolving {
        let host = name.as_str().to_string();
        Box::pin(async move {
            if is_private_host(&host) {
                return Err(Box::new(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "private targets are not allowed",
                )) as Box<dyn std::error::Error + Send + Sync>);
            }
            let addrs: Vec<SocketAddr> = tokio::net::lookup_host((host.as_str(), 0))
                .await
                .map_err(|e| Box::new(e) as Box<dyn std::error::Error + Send + Sync>)?
                .collect();
            if addrs.is_empty() {
                return Err(Box::new(std::io::Error::new(
                    std::io::ErrorKind::NotFound,
                    "unable to resolve upstream host",
                )) as Box<dyn std::error::Error + Send + Sync>);
            }
            for addr in &addrs {
                if is_private_ip(addr.ip()) {
                    return Err(Box::new(std::io::Error::new(
                        std::io::ErrorKind::PermissionDenied,
                        "private targets are not allowed",
                    )) as Box<dyn std::error::Error + Send + Sync>);
                }
            }
            let iter: Addrs = Box::new(addrs.into_iter());
            Ok(iter)
        })
    }
}

fn public_redirect_policy() -> reqwest::redirect::Policy {
    reqwest::redirect::Policy::custom(|attempt| {
        if attempt.previous().len() >= 10 {
            attempt.error("too many redirects")
        } else if !matches!(attempt.url().scheme(), "http" | "https") || is_private_url(attempt.url()) {
            attempt.error("redirect to private or non-http target is not allowed")
        } else {
            attempt.follow()
        }
    })
}

fn is_allowed_main_navigation(url: &url::Url) -> bool {
    match url.scheme() {
        "tauri" | "asset" => true,
        "about" => url.as_str() == "about:blank",
        "http" | "https" => {
            let host = url.host_str().unwrap_or("");
            if host.eq_ignore_ascii_case("tauri.localhost") {
                return true;
            }
            if cfg!(debug_assertions) && matches!(host, "localhost" | "127.0.0.1") {
                return true;
            }
            false
        }
        _ => false,
    }
}

fn navigation_guard_plugin<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("navigation-guard")
        .on_navigation(|webview, url| {
            if webview.label() == MAIN_WEBVIEW_LABEL {
                is_allowed_main_navigation(url)
            } else {
                matches!(url.scheme(), "about")
                    || (matches!(url.scheme(), "http" | "https") && !is_private_url(url))
            }
        })
        .build()
}

fn require_main_webview<R: tauri::Runtime>(
    webview: &tauri::WebviewWindow<R>,
) -> Result<(), String> {
    if webview.label() == MAIN_WEBVIEW_LABEL {
        Ok(())
    } else {
        Err("command is unavailable from this webview".to_string())
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FetchArgs {
    pub url: String,
    #[serde(default = "default_method")]
    pub method: String,
    #[serde(default)]
    pub headers: HashMap<String, String>,
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub dom: bool,
    #[serde(default)]
    pub wait_for: Option<String>,
    /// "manual" returns redirect responses instead of following them (the
    /// plugin handles the hop, e.g. to read `set-cookie` from a 3xx).
    #[serde(default)]
    pub redirect: Option<String>,
    /// Explicitly bypasses the private/loopback SSRF blocklist for trusted
    /// user-configured endpoints (self-hosted LAN plugin repos and sync servers).
    /// Plugin sandbox fetches never set this flag.
    #[serde(default)]
    pub allow_private: bool,
}

fn default_method() -> String {
    "GET".to_string()
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FetchResult {
    pub status: u16,
    pub headers: HashMap<String, String>,
    pub body: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
}

/// Duplicate response headers (most importantly `set-cookie`) are joined with
/// '\n' so callers receive every value; this is the documented `FetchResult`
/// contract (packages/core FetchInit.redirect).
fn push_response_header(headers: &mut HashMap<String, String>, key: &str, value: &str) {
    match headers.get_mut(key) {
        Some(existing) => {
            existing.push('\n');
            existing.push_str(value);
        }
        None => {
            headers.insert(key.to_string(), value.to_string());
        }
    }
}

/// CORS-free fetch for plugins. Runs server-side in the native shell, so source
/// sites can be reached without a proxy. DOM requests are rendered by the
/// app's hidden WebView so site JavaScript can populate the page first.
#[tauri::command]
async fn fetch_url(
    webview: tauri::WebviewWindow,
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    args: FetchArgs,
) -> Result<FetchResult, String> {
    require_main_webview(&webview)?;
    if args.dom {
        return render_dom(&app, &state.dom_renderer, args).await;
    }

    // Plugin code is untrusted: constrain where and how it can fetch.
    let target = validate_target_url(&args.url, args.allow_private)?;
    let method = args.method.to_ascii_uppercase();
    if !matches!(method.as_str(), "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE") {
        return Err(format!("unsupported method: {}", args.method));
    }

    // `redirect: "manual"` serves the request through the no-follow client so
    // the plugin sees the 3xx hop (and its `set-cookie`) itself.
    let manual = args.redirect.as_deref() == Some("manual");
    let client = match (args.allow_private, manual) {
        (true, true) => &state.trusted_no_redirect_client,
        (true, false) => &state.trusted_client,
        (false, true) => &state.no_redirect_client,
        (false, false) => &state.client,
    };
    let mut req = client
        .request(
            reqwest::Method::from_bytes(method.as_bytes()).map_err(|e| e.to_string())?,
            target,
        )
        .header("user-agent", "woyomi/0.1 (+native)")
        .header("accept", "*/*");

    for (k, v) in &args.headers {
        if STRIPPED_FETCH_HEADERS.contains(&k.to_ascii_lowercase().as_str()) {
            continue;
        }
        req = req.header(k, v);
    }
    if let Some(b) = &args.body {
        req = req.body(b.clone());
    }

    let mut resp = req
        .send()
        .await
        // Error-message prefixes "fetch failed:"/"read body:" are a stable
        // contract: the web app classifies network failures by them
        // (apps/app/src/scrape.ts `isNetworkError`). Keep them on rename.
        .map_err(|e| format!("fetch failed: {e}"))?;
    let final_url = resp.url().to_string();
    let status = resp.status().as_u16();
    let mut headers = HashMap::new();
    for (k, v) in resp.headers() {
        if let Ok(hv) = v.to_str() {
            push_response_header(&mut headers, &k.to_string(), hv);
        }
    }
    // Cap the body: `resp.text()` is unbounded and a hostile endpoint could
    // OOM the app.
    let mut raw: Vec<u8> = Vec::new();
    while let Some(chunk) = resp.chunk().await.map_err(|e| format!("read body: {e}"))? {
        if raw.len() + chunk.len() > FETCH_MAX_BODY_BYTES {
            return Err(format!("response body exceeds {FETCH_MAX_BODY_BYTES} bytes"));
        }
        raw.extend_from_slice(&chunk);
    }
    // Decode the bounded body through reqwest to preserve charset and BOM handling.
    let body = decode_fetch_body(raw, resp.headers().get(reqwest::header::CONTENT_TYPE)).await?;

    Ok(FetchResult {
        status,
        headers,
        body,
        url: Some(final_url),
    })
}

async fn decode_fetch_body(
    raw: Vec<u8>,
    content_type: Option<&reqwest::header::HeaderValue>,
) -> Result<String, String> {
    let mut bounded = http::Response::builder();
    if let Some(content_type) = content_type {
        bounded = bounded.header(reqwest::header::CONTENT_TYPE, content_type);
    }
    let bounded = bounded.body(raw).map_err(|e| format!("decode body: {e}"))?;
    reqwest::Response::from(bounded)
        .text()
        .await
        .map_err(|e| format!("decode body: {e}"))
}

/// Framing/host headers a plugin must not control: they corrupt the request or
/// impersonate the upstream. Content credentials (cookie/authorization) pass
/// through — authenticated scraping is the plugin's own concern.
const STRIPPED_FETCH_HEADERS: &[&str] = &[
    "host",
    "content-length",
    "connection",
    "transfer-encoding",
    "te",
    "keep-alive",
    "upgrade",
    "proxy-authorization",
    "proxy-connection",
];

const FETCH_MAX_BODY_BYTES: usize = 12 * 1024 * 1024;

#[cfg(desktop)]
const DOM_RENDERER_LABEL: &str = "dom-renderer";
const DOM_RENDER_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);
#[cfg(desktop)]
const DOM_SETTLE_DELAY: std::time::Duration = std::time::Duration::from_millis(350);
#[cfg(desktop)]
const DOM_WAIT_POLL_DELAY: std::time::Duration = std::time::Duration::from_millis(100);
const DOM_MAX_BODY_BYTES: usize = 5 * 1024 * 1024;

struct DomPending {
    id: u64,
    #[allow(dead_code)]
    wait_for: Option<String>,
    #[allow(dead_code)]
    snapshot_started: bool,
    response: oneshot::Sender<Result<String, String>>,
}

/// A single WebView is deliberately shared: navigation is stateful, so DOM
/// requests must not overlap or one source could receive another page's HTML.
struct DomRenderer {
    gate: Mutex<()>,
    pending: StdMutex<Option<DomPending>>,
    next_id: std::sync::atomic::AtomicU64,
}

impl DomRenderer {
    fn new() -> Self {
        Self {
            gate: Mutex::new(()),
            pending: StdMutex::new(None),
            next_id: std::sync::atomic::AtomicU64::new(1),
        }
    }

    fn begin(&self, wait_for: Option<String>) -> (u64, oneshot::Receiver<Result<String, String>>) {
        let id = self
            .next_id
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let (response, receiver) = oneshot::channel();
        *self
            .pending
            .lock()
            .expect("dom renderer pending lock poisoned") = Some(DomPending {
            id,
            wait_for,
            snapshot_started: false,
            response,
        });
        (id, receiver)
    }

    #[cfg(any(desktop, test))]
    fn navigation_finished(&self) -> Option<(u64, Option<String>)> {
        let mut pending = self
            .pending
            .lock()
            .expect("dom renderer pending lock poisoned");
        let pending = pending.as_mut()?;
        if pending.snapshot_started {
            return None;
        }
        pending.snapshot_started = true;
        Some((pending.id, pending.wait_for.clone()))
    }

    #[cfg(desktop)]
    fn is_active(&self, id: u64) -> bool {
        self.pending
            .lock()
            .expect("dom renderer pending lock poisoned")
            .as_ref()
            .is_some_and(|pending| pending.id == id)
    }

    fn complete(&self, id: u64, result: Result<String, String>) {
        let mut current = self
            .pending
            .lock()
            .expect("dom renderer pending lock poisoned");
        let pending = if current.as_ref().is_some_and(|pending| pending.id == id) {
            current.take()
        } else {
            None
        };
        if let Some(pending) = pending {
            let _ = pending.response.send(result);
        }
    }

    fn cancel(&self, id: u64) {
        let mut pending = self
            .pending
            .lock()
            .expect("dom renderer pending lock poisoned");
        if pending.as_ref().is_some_and(|job| job.id == id) {
            pending.take();
        }
    }
}

#[cfg(target_os = "android")]
static GLOBAL_DOM_RENDERER: OnceLock<Arc<DomRenderer>> = OnceLock::new();

#[cfg(target_os = "android")]
#[no_mangle]
pub extern "system" fn Java_app_rgw_woyomi_AndroidDomRenderer_onDomResult(
    mut env: jni::JNIEnv,
    _class: jni::objects::JClass,
    id: jni::sys::jlong,
    html: jni::objects::JString,
    error: jni::objects::JString,
) {
    let html_opt: Option<String> = if !html.is_null() {
        match env.get_string(&html) {
            Ok(s) => Some(s.into()),
            Err(e) => {
                eprintln!("get_string html failed: {e}");
                None
            }
        }
    } else {
        None
    };
    let error_opt: Option<String> = if !error.is_null() {
        match env.get_string(&error) {
            Ok(s) => Some(s.into()),
            Err(e) => {
                eprintln!("get_string error failed: {e}");
                None
            }
        }
    } else {
        None
    };
    let result = match (html_opt, error_opt) {
        (Some(body), None) => {
            if body.len() > DOM_MAX_BODY_BYTES {
                Err("rendered DOM exceeds 5 MB".to_string())
            } else {
                Ok(body)
            }
        }
        (_, Some(err)) => Err(err),
        _ => Err("DOM render returned empty response".to_string()),
    };

    if let Some(renderer) = GLOBAL_DOM_RENDERER.get() {
        renderer.complete(id as u64, result);
    }
}

#[cfg(desktop)]
struct ResetDomWindow<R: tauri::Runtime>(tauri::WebviewWindow<R>);

#[cfg(desktop)]
impl<R: tauri::Runtime> Drop for ResetDomWindow<R> {
    fn drop(&mut self) {
        if let Ok(blank) = url::Url::parse("about:blank") {
            let _ = self.0.navigate(blank);
        }
    }
}

#[cfg(desktop)]
async fn render_dom(
    app: &tauri::AppHandle,
    renderer: &Arc<DomRenderer>,
    args: FetchArgs,
) -> Result<FetchResult, String> {
    if !args.method.eq_ignore_ascii_case("GET") || args.body.is_some() {
        return Err("fetch_url mode=dom supports GET requests only".to_string());
    }
    if !args.headers.is_empty() {
        return Err("fetch_url mode=dom does not support custom request headers".to_string());
    }
    let url = validate_target_url(&args.url, false)?;
    // Verify DNS resolution before navigating the hidden WebView so domains
    // resolving to loopback/LAN/metadata cannot be rendered.
    if let Some(host) = url.host_str() {
        let bare = host.trim_start_matches('[').trim_end_matches(']');
        let addrs: Vec<SocketAddr> = tokio::net::lookup_host((bare, 0))
            .await
            .map_err(|e| format!("resolve DOM host: {e}"))?
            .collect();
        if addrs.is_empty() || addrs.iter().any(|addr| is_private_ip(addr.ip())) {
            return Err("private targets are not allowed".to_string());
        }
    }

    let _gate = renderer.gate.lock().await;
    let window = app
        .get_webview_window(DOM_RENDERER_LABEL)
        .ok_or_else(|| "DOM renderer is unavailable on this platform".to_string())?;
    let _reset = ResetDomWindow(window.clone());
    let (id, receiver) = renderer.begin(args.wait_for);
    if let Err(error) = window.navigate(url) {
        renderer.cancel(id);
        return Err(format!("start DOM navigation: {error}"));
    }

    let body = match tokio::time::timeout(DOM_RENDER_TIMEOUT, receiver).await {
        Ok(Ok(Ok(body))) => body,
        Ok(Ok(Err(error))) => return Err(error),
        Ok(Err(_)) => return Err("DOM renderer stopped before the page was ready".to_string()),
        Err(_) => {
            renderer.cancel(id);
            return Err("DOM page rendering timed out".to_string());
        }
    };

    Ok(FetchResult {
        // Tauri exposes navigation completion but not upstream response metadata.
        // This is 200 only when rendering itself completed successfully.
        status: 200,
        headers: HashMap::new(),
        body,
        url: None,
    })
}

#[cfg(target_os = "android")]
async fn render_dom(
    _app: &tauri::AppHandle,
    renderer: &Arc<DomRenderer>,
    args: FetchArgs,
) -> Result<FetchResult, String> {
    if !args.method.eq_ignore_ascii_case("GET") || args.body.is_some() {
        return Err("fetch_url mode=dom supports GET requests only".to_string());
    }
    if !args.headers.is_empty() {
        return Err("fetch_url mode=dom does not support custom request headers".to_string());
    }
    let url = validate_target_url(&args.url, false)?;
    if let Some(host) = url.host_str() {
        let bare = host.trim_start_matches('[').trim_end_matches(']');
        let addrs: Vec<SocketAddr> = tokio::net::lookup_host((bare, 0))
            .await
            .map_err(|e| format!("resolve DOM host: {e}"))?
            .collect();
        if addrs.is_empty() || addrs.iter().any(|addr| is_private_ip(addr.ip())) {
            return Err("private targets are not allowed".to_string());
        }
    }

    let _gate = renderer.gate.lock().await;
    let (id, receiver) = renderer.begin(args.wait_for.clone());

    let target_url = args.url.clone();
    let wait_for = args.wait_for.clone();
    let cancel_renderer = renderer.clone();

    let (tx, rx) = oneshot::channel();
    wry::prelude::dispatch(move |env, activity, _webview| {
        let res = (|| -> Result<(), String> {
            let url_jstring = env
                .new_string(&target_url)
                .map_err(|e| format!("JNI new_string url: {e}"))?;
            let wait_for_jstring = match &wait_for {
                Some(w) => env
                    .new_string(w)
                    .map_err(|e| format!("JNI new_string wait_for: {e}"))?,
                None => jni::objects::JString::from(jni::objects::JObject::null()),
            };

            let class_loader = env
                .call_method(activity, "getClassLoader", "()Ljava/lang/ClassLoader;", &[])
                .map_err(|e| format!("get class loader: {e}"))?
                .l()
                .map_err(|e| format!("class loader object: {e}"))?;

            let class_name = env
                .new_string("app.rgw.woyomi.AndroidDomRenderer")
                .map_err(|e| format!("new_string class name: {e}"))?;

            let renderer_class_obj = env
                .call_method(
                    &class_loader,
                    "loadClass",
                    "(Ljava/lang/String;)Ljava/lang/Class;",
                    &[jni::objects::JValue::Object(&class_name)],
                )
                .map_err(|e| format!("load AndroidDomRenderer class: {e}"))?
                .l()
                .map_err(|e| format!("renderer class obj: {e}"))?;

            let renderer_class = jni::objects::JClass::from(renderer_class_obj);

            env.call_static_method(
                renderer_class,
                "renderDom",
                "(Landroid/app/Activity;JLjava/lang/String;Ljava/lang/String;)V",
                &[
                    jni::objects::JValue::Object(activity),
                    jni::objects::JValue::Long(id as i64),
                    jni::objects::JValue::Object(&url_jstring),
                    jni::objects::JValue::Object(&wait_for_jstring),
                ],
            )
            .map_err(|e| format!("call renderDom: {e}"))?;
            Ok(())
        })();
        let _ = tx.send(res);
    });

    let dispatch_result = match rx.await {
        Ok(res) => res,
        Err(_) => Err("failed to dispatch to Android context".to_string()),
    };

    if let Err(err) = dispatch_result {
        cancel_renderer.cancel(id);
        return Err(err);
    }

    let body = match tokio::time::timeout(DOM_RENDER_TIMEOUT, receiver).await {
        Ok(Ok(Ok(body))) => body,
        Ok(Ok(Err(error))) => return Err(error),
        Ok(Err(_)) => return Err("DOM renderer stopped before the page was ready".to_string()),
        Err(_) => {
            renderer.cancel(id);
            return Err("DOM page rendering timed out".to_string());
        }
    };

    Ok(FetchResult {
        status: 200,
        headers: HashMap::new(),
        body,
        url: None,
    })
}

#[cfg(not(any(desktop, target_os = "android")))]
async fn render_dom(
    _app: &tauri::AppHandle,
    _renderer: &Arc<DomRenderer>,
    _args: FetchArgs,
) -> Result<FetchResult, String> {
    Err("DOM renderer is unavailable on this platform".to_string())
}

#[cfg(any(desktop, test))]
fn dom_snapshot_script() -> &'static str {
    "document.documentElement ? document.documentElement.outerHTML : ''"
}

#[cfg(any(desktop, test))]
fn dom_selector_script(selector: &str) -> String {
    let selector = serde_json::to_string(selector).expect("selector serialization cannot fail");
    format!("(() => {{ try {{ return !!document.querySelector({selector}); }} catch {{ return false; }} }})()")
}

#[cfg(desktop)]
fn complete_dom_snapshot<R: tauri::Runtime>(
    window: tauri::WebviewWindow<R>,
    renderer: Arc<DomRenderer>,
    id: u64,
) {
    if !renderer.is_active(id) {
        return;
    }
    let callback_renderer = renderer.clone();
    if let Err(error) = window.eval_with_callback(dom_snapshot_script(), move |value| {
        let result = serde_json::from_str::<String>(&value)
            .map_err(|error| format!("serialize DOM: {error}"))
            .and_then(|body| {
                if body.len() > DOM_MAX_BODY_BYTES {
                    Err("rendered DOM exceeds 5 MB".to_string())
                } else {
                    Ok(body)
                }
            });
        callback_renderer.complete(id, result);
    }) {
        renderer.complete(id, Err(format!("evaluate DOM: {error}")));
    }
}

#[cfg(desktop)]
fn poll_dom_selector<R: tauri::Runtime>(
    window: tauri::WebviewWindow<R>,
    renderer: Arc<DomRenderer>,
    id: u64,
    selector: String,
) {
    if !renderer.is_active(id) {
        return;
    }
    let callback_window = window.clone();
    let callback_renderer = renderer.clone();
    let callback_selector = selector.clone();
    if let Err(error) = window.eval_with_callback(dom_selector_script(&selector), move |value| {
        let found = serde_json::from_str::<bool>(&value).unwrap_or(false);
        if found {
            complete_dom_snapshot(callback_window.clone(), callback_renderer.clone(), id);
            return;
        }
        let next_window = callback_window.clone();
        let next_renderer = callback_renderer.clone();
        let next_selector = callback_selector.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(DOM_WAIT_POLL_DELAY).await;
            poll_dom_selector(next_window, next_renderer, id, next_selector);
        });
    }) {
        renderer.complete(id, Err(format!("evaluate DOM selector: {error}")));
    }
}

#[cfg(desktop)]
fn setup_dom_renderer(app: &tauri::App, renderer: Arc<DomRenderer>) -> tauri::Result<()> {
    let on_load_renderer = renderer.clone();
    let builder = tauri::WebviewWindowBuilder::new(
        app,
        DOM_RENDERER_LABEL,
        tauri::WebviewUrl::External(url::Url::parse("about:blank").expect("valid blank url")),
    )
    .visible(false)
    .skip_taskbar(true)
    .incognito(true);

    builder
        .on_navigation(|url| {
            matches!(url.scheme(), "about")
                || (matches!(url.scheme(), "http" | "https") && !is_private_url(url))
        })
        .on_page_load(move |window, payload| {
            if payload.event() != tauri::webview::PageLoadEvent::Finished {
                return;
            }
            if payload.url().scheme() == "about" {
                return;
            }
            // The renderer serializes jobs, but Tauri does not expose a navigation
            // id. Some backends emit only a redirected final URL or omit repeated
            // Started events, so the active job owns the next Finished event.
            let Some((id, wait_for)) = on_load_renderer.navigation_finished() else {
                return;
            };
            let renderer = on_load_renderer.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(DOM_SETTLE_DELAY).await;
                if let Some(selector) = wait_for {
                    poll_dom_selector(window, renderer, id, selector);
                } else {
                    complete_dom_snapshot(window, renderer, id);
                }
            });
        })
        .build()
        .map_err(|error| {
            eprintln!("DOM renderer unavailable: {error}");
            error
        })
        .ok();
    Ok(())
}

#[cfg(not(desktop))]
fn setup_dom_renderer(_app: &tauri::App, _renderer: Arc<DomRenderer>) -> tauri::Result<()> {
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StartDownloadAssetArgs {
    file_id: String,
    index: u32,
    url: String,
    #[serde(default)]
    headers: HashMap<String, String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DownloadAssetArgs {
    file_id: String,
    index: u32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoveDownloadFilesArgs {
    file_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CleanupDownloadsArgs {
    keep_file_ids: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CacheCoverImageArgs {
    url: String,
    #[serde(default)]
    headers: HashMap<String, String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoveCachedCoverArgs {
    file_hash: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CachedCoverImage {
    file_hash: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DownloadAssetStatus {
    state: DownloadState,
    downloaded_bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    total_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    content_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    completed_segments: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    total_segments: Option<u32>,
}

#[derive(Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
enum DownloadState {
    Downloading,
    Complete,
    Failed,
    Cancelled,
}

struct DownloadJob {
    status: DownloadAssetStatus,
    cancel: watch::Sender<bool>,
}

type DownloadKey = (String, u32);

pub struct AppState {
    pub client: reqwest::Client,
    /// Same transport that never follows redirects, for `redirect: "manual"`.
    no_redirect_client: reqwest::Client,
    /// Trusted clients for explicit user-configured endpoints (self-hosted LAN repos/sync).
    trusted_client: reqwest::Client,
    trusted_no_redirect_client: reqwest::Client,
    download_client: reqwest::Client,
    /// Redirect-free client for segment/key downloads so custom headers are
    /// stripped whenever a redirect crosses to an unrelated origin.
    segment_client: reqwest::Client,
    jobs: Arc<Mutex<HashMap<DownloadKey, DownloadJob>>>,
    dom_renderer: Arc<DomRenderer>,
}

fn validate_file_id(file_id: &str) -> Result<(), String> {
    if !file_id.is_empty()
        && file_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
    {
        Ok(())
    } else {
        Err("invalid fileId".to_string())
    }
}

fn downloads_root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_local_data_dir()
        .map(|path| path.join("downloads"))
        .map_err(|e| format!("resolve app local data directory: {e}"))
}

fn covers_root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_local_data_dir()
        .map(|path| path.join("covers"))
        .map_err(|e| format!("resolve app local data directory: {e}"))
}

fn cover_hash(url: &str) -> String {
    format!("{:x}", Sha256::digest(url.as_bytes()))
}

fn validate_cover_hash(hash: &str) -> Result<(), String> {
    if hash.len() == 64 && hash.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        Ok(())
    } else {
        Err("invalid cover hash".to_string())
    }
}

#[tauri::command]
async fn cache_cover_image(
    webview: tauri::WebviewWindow,
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    args: CacheCoverImageArgs,
) -> Result<CachedCoverImage, String> {
    require_main_webview(&webview)?;
    let url = validate_target_url(&args.url, false)?;
    let file_hash = cover_hash(&args.url);
    let root = covers_root(&app)?;
    let image_path = root.join(&file_hash);
    if tokio::fs::try_exists(&image_path)
        .await
        .map_err(|e| format!("check cached cover: {e}"))?
    {
        return Ok(CachedCoverImage { file_hash });
    }

    let mut request = state.client.get(url);
    for (name, value) in args.headers {
        if STRIPPED_FETCH_HEADERS.contains(&name.to_ascii_lowercase().as_str()) {
            continue;
        }
        request = request.header(name, value);
    }
    let mut response = request
        .send()
        .await
        .map_err(|e| format!("download cover: {e}"))?;
    if !response.status().is_success() {
        return Err(format!("cover returned HTTP {}", response.status()));
    }
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .map(str::trim)
        .filter(|value| value.to_ascii_lowercase().starts_with("image/") && allowed_content_type(value))
        .unwrap_or("image/jpeg")
        .to_string();

    // Cap cover downloads so a hostile server cannot OOM the app.
    let mut body: Vec<u8> = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|e| format!("read cover: {e}"))?
    {
        if body.len() + chunk.len() > FETCH_MAX_BODY_BYTES {
            return Err(format!("cover exceeds {FETCH_MAX_BODY_BYTES} bytes"));
        }
        body.extend_from_slice(&chunk);
    }

    tokio::fs::create_dir_all(&root)
        .await
        .map_err(|e| format!("create covers directory: {e}"))?;
    let nonce = generate_proxy_token()?;
    let type_tmp = root.join(format!("{file_hash}.type.{nonce}.part"));
    let type_path = root.join(format!("{file_hash}.type"));
    let img_tmp = root.join(format!("{file_hash}.{nonce}.part"));

    // Write `.type` atomically first, then the image body, so `try_exists(&image_path)`
    // only succeeds once both files are completely committed on disk.
    let write_result = async {
        tokio::fs::write(&type_tmp, &content_type)
            .await
            .map_err(|e| format!("write cover content type: {e}"))?;
        tokio::fs::rename(&type_tmp, &type_path)
            .await
            .map_err(|e| format!("commit cover content type: {e}"))?;
        let mut file = tokio::fs::File::create(&img_tmp)
            .await
            .map_err(|e| format!("create cover temp file: {e}"))?;
        file.write_all(&body)
            .await
            .map_err(|e| format!("write cover: {e}"))?;
        file.sync_data()
            .await
            .map_err(|e| format!("sync cover: {e}"))?;
        drop(file);
        tokio::fs::rename(&img_tmp, &image_path)
            .await
            .map_err(|e| format!("commit cover: {e}"))?;
        Ok::<(), String>(())
    }
    .await;

    if let Err(err) = write_result {
        let _ = tokio::fs::remove_file(&type_tmp).await;
        let _ = tokio::fs::remove_file(&img_tmp).await;
        return Err(err);
    }

    Ok(CachedCoverImage { file_hash })
}

#[tauri::command]
async fn remove_cached_cover(
    webview: tauri::WebviewWindow,
    app: tauri::AppHandle,
    args: RemoveCachedCoverArgs,
) -> Result<(), String> {
    require_main_webview(&webview)?;
    validate_cover_hash(&args.file_hash)?;
    let root = covers_root(&app)?;
    for path in [
        root.join(&args.file_hash),
        root.join(format!("{}.type", args.file_hash)),
    ] {
        match tokio::fs::remove_file(path).await {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(format!("remove cached cover: {error}")),
        }
    }
    Ok(())
}

#[tauri::command]
async fn start_download_asset(
    webview: tauri::WebviewWindow,
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    args: StartDownloadAssetArgs,
) -> Result<(), String> {
    require_main_webview(&webview)?;
    validate_file_id(&args.file_id)?;
    let url = validate_target_url(&args.url, false)?;

    let directory = downloads_root(&app)?.join(&args.file_id);
    let key = (args.file_id.clone(), args.index);
    let (cancel, cancelled) = watch::channel(false);
    let client = state.download_client.clone();
    let jobs = state.jobs.clone();
    let mut job_map = jobs.lock().await;
    if job_map
        .get(&key)
        .is_some_and(|job| job.status.state == DownloadState::Downloading)
    {
        return Err("asset is already downloading".to_string());
    }
    // Terminal entries are finished tasks (status is only set once the task
    // stops writing), so they can be dropped before inserting the new job —
    // otherwise the map grows by one entry per asset over a session.
    job_map.retain(|_, job| job.status.state == DownloadState::Downloading);
    job_map.insert(
        key.clone(),
        DownloadJob {
            status: DownloadAssetStatus {
                state: DownloadState::Downloading,
                downloaded_bytes: 0,
                total_bytes: None,
                content_type: None,
                error: None,
                completed_segments: None,
                total_segments: None,
            },
            cancel,
        },
    );
    drop(job_map);

    let part_path = directory.join(format!("{}.part", args.index));
    tauri::async_runtime::spawn(async move {
        if let Err(error) = download_asset(
            client,
            jobs.clone(),
            key.clone(),
            cancelled,
            url,
            args.headers,
            directory,
        )
        .await
        {
            if let Err(error) = tokio::fs::remove_file(&part_path).await {
                if error.kind() != std::io::ErrorKind::NotFound {
                    eprintln!("downloads: clean up partial download: {error}");
                }
            }
            let mut jobs = jobs.lock().await;
            if let Some(job) = jobs.get_mut(&key) {
                if *job.cancel.borrow() {
                    job.status.state = DownloadState::Cancelled;
                    job.status.error = None;
                } else {
                    job.status.state = DownloadState::Failed;
                    job.status.error = Some(error);
                }
            }
        }
    });

    Ok(())
}

async fn download_asset(
    client: reqwest::Client,
    jobs: Arc<Mutex<HashMap<DownloadKey, DownloadJob>>>,
    key: DownloadKey,
    mut cancelled: watch::Receiver<bool>,
    url: reqwest::Url,
    headers: HashMap<String, String>,
    directory: PathBuf,
) -> Result<(), String> {
    let part_path = directory.join(format!("{}.part", key.1));
    let final_path = directory.join(key.1.to_string());
    let mut request = client.get(url);
    for (name, value) in headers {
        if STRIPPED_FETCH_HEADERS.contains(&name.to_ascii_lowercase().as_str()) {
            continue;
        }
        request = request.header(name, value);
    }
    let mut response = tokio::select! {
        result = request.send() => result.map_err(|e| format!("download failed: {e}"))?,
        _ = cancelled.changed() => return Err("download cancelled".to_string()),
    };
    if !response.status().is_success() {
        return Err(format!("download returned HTTP {}", response.status()));
    }

    let total_bytes = response.content_length();
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    {
        let mut jobs = jobs.lock().await;
        if let Some(job) = jobs.get_mut(&key) {
            job.status.total_bytes = total_bytes;
            job.status.content_type = content_type;
        }
    }

    // Do not drop blocking fs futures inside `select!`: check cancellation
    // before and after directory/file creation so cleanup cannot race a still-running
    // `spawn_blocking` task recreating the directory or `.part` file.
    if *cancelled.borrow() {
        return Err("download cancelled".to_string());
    }
    tokio::fs::create_dir_all(&directory)
        .await
        .map_err(|e| format!("create download directory: {e}"))?;
    if *cancelled.borrow() {
        return Err("download cancelled".to_string());
    }
    let mut file = tokio::fs::File::create(&part_path)
        .await
        .map_err(|e| format!("create partial download: {e}"))?;
    if *cancelled.borrow() {
        return Err("download cancelled".to_string());
    }
    let mut written_bytes: u64 = 0;
    loop {
        let chunk = tokio::select! {
            result = response.chunk() => result.map_err(|e| format!("read download: {e}"))?,
            _ = cancelled.changed() => return Err("download cancelled".to_string()),
        };
        let Some(chunk) = chunk else {
            break;
        };
        file.write_all(&chunk)
            .await
            .map_err(|e| format!("write download: {e}"))?;
        written_bytes += chunk.len() as u64;
        let mut jobs = jobs.lock().await;
        if let Some(job) = jobs.get_mut(&key) {
            job.status.downloaded_bytes = written_bytes;
        }
    }
    if *cancelled.borrow() {
        return Err("download cancelled".to_string());
    }
    if let Some(expected) = total_bytes {
        if written_bytes != expected {
            return Err(format!(
                "download truncated: received {written_bytes} of {expected} bytes"
            ));
        }
    }
    file.sync_data()
        .await
        .map_err(|e| format!("sync download: {e}"))?;
    drop(file);
    if *cancelled.borrow() {
        return Err("download cancelled".to_string());
    }
    tokio::fs::rename(&part_path, &final_path)
        .await
        .map_err(|e| format!("finish download: {e}"))?;

    let mut jobs = jobs.lock().await;
    if let Some(job) = jobs.get_mut(&key) {
        job.status.state = DownloadState::Complete;
    }
    Ok(())
}

#[tauri::command]
async fn start_download_segments(
    webview: tauri::WebviewWindow,
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    args: segments::StartDownloadSegmentsArgs,
) -> Result<(), String> {
    segments::start_download_segments_impl(webview, app, state, args).await
}

#[tauri::command]
async fn download_asset_status(
    webview: tauri::WebviewWindow,
    state: tauri::State<'_, AppState>,
    args: DownloadAssetArgs,
) -> Result<DownloadAssetStatus, String> {
    require_main_webview(&webview)?;
    validate_file_id(&args.file_id)?;
    state
        .jobs
        .lock()
        .await
        .get(&(args.file_id, args.index))
        .map(|job| job.status.clone())
        .ok_or_else(|| "unknown download asset".to_string())
}

#[tauri::command]
async fn cancel_download_asset(
    webview: tauri::WebviewWindow,
    state: tauri::State<'_, AppState>,
    args: DownloadAssetArgs,
) -> Result<(), String> {
    require_main_webview(&webview)?;
    validate_file_id(&args.file_id)?;
    let jobs = state.jobs.lock().await;
    let job = jobs
        .get(&(args.file_id, args.index))
        .ok_or_else(|| "unknown download asset".to_string())?;
    if job.status.state == DownloadState::Downloading {
        let _ = job.cancel.send(true);
    }
    Ok(())
}

#[tauri::command]
async fn remove_download_files(
    webview: tauri::WebviewWindow,
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    args: RemoveDownloadFilesArgs,
) -> Result<(), String> {
    require_main_webview(&webview)?;
    validate_file_id(&args.file_id)?;
    // Cancel any in-flight asset for this file and wait for its task to stop
    // writing before deleting: the task recreates directories and .part files
    // as it runs, which would orphan files the app no longer tracks. Terminal
    // job status is only set after the task's last write, so "not downloading"
    // means the disk is quiet.
    {
        let mut jobs = state.jobs.lock().await;
        for (key, job) in jobs.iter_mut() {
            if key.0 == args.file_id && job.status.state == DownloadState::Downloading {
                let _ = job.cancel.send(true);
            }
        }
    }
    for _ in 0..100 {
        {
            let jobs = state.jobs.lock().await;
            let active = jobs
                .iter()
                .any(|(key, job)| key.0 == args.file_id && job.status.state == DownloadState::Downloading);
            if !active {
                break;
            }
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    {
        let mut jobs = state.jobs.lock().await;
        // A timeout does not prove the disk is quiet. Keep the job and files
        // rather than racing a task still writing (JS guards cannot stop it).
        if jobs.iter().any(|(key, job)| {
            key.0 == args.file_id && job.status.state == DownloadState::Downloading
        }) {
            return Err("download cancellation timed out; files were preserved".to_string());
        }
        jobs.retain(|key, _| key.0 != args.file_id);
    }
    let directory = downloads_root(&app)?.join(args.file_id);
    match tokio::fs::remove_dir_all(directory).await {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("remove download files: {error}")),
    }
}

/// Startup sweep: drop `.part` leftovers inside known download directories.
/// Unknown directories are preserved: an incomplete DB read is not proof that
/// their offline data is orphaned.
#[tauri::command]
async fn cleanup_downloads(
    webview: tauri::WebviewWindow,
    app: tauri::AppHandle,
    args: CleanupDownloadsArgs,
) -> Result<(), String> {
    require_main_webview(&webview)?;
    let root = downloads_root(&app)?;
    cleanup_downloads_at(&root, &args.keep_file_ids).await
}

async fn cleanup_downloads_at(root: &Path, keep_file_ids: &[String]) -> Result<(), String> {
    let mut entries = match tokio::fs::read_dir(&root).await {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(format!("list downloads: {error}")),
    };
    while let Some(entry) = entries
        .next_entry()
        .await
        .map_err(|e| format!("list downloads: {e}"))?
    {
        let name = entry.file_name().to_string_lossy().into_owned();
        let path = entry.path();
        let is_real_dir = entry
            .file_type()
            .await
            .map(|ft| ft.is_dir() && !ft.is_symlink())
            .unwrap_or(false);
        if !is_real_dir {
            continue;
        }
        if !keep_file_ids.iter().any(|id| *id == name) {
            continue;
        }
        // Kept record: only stale .part files inside are garbage.
        let mut files = match tokio::fs::read_dir(&path).await {
            Ok(files) => files,
            Err(error) => {
                eprintln!("downloads: list download directory: {error}");
                continue;
            }
        };
        while let Some(file) = files.next_entry().await.transpose() {
            let file = match file {
                Ok(file) => file,
                Err(error) => {
                    eprintln!("downloads: list download directory: {error}");
                    break;
                }
            };
            if file.file_name().to_string_lossy().ends_with(".part") {
                if let Err(error) = tokio::fs::remove_file(file.path()).await {
                    eprintln!("downloads: remove stale partial download: {error}");
                }
            }
        }
    }
    Ok(())
}

/// Base URL of the localhost media-stream proxy. The player points the <video>
/// at `{base}/stream?url=...&headers=...` so header-gated streams (e.g. a
/// Referer) play; the proxy forwards Range for seeking. The base embeds the
/// per-process auth token every proxy URL must carry.
#[tauri::command]
fn stream_proxy_base(
    webview: tauri::WebviewWindow,
    app: tauri::AppHandle,
) -> Result<String, String> {
    require_main_webview(&webview)?;
    let proxy = stream_proxy(downloads_root(&app)?)?;
    Ok(format!("http://127.0.0.1:{}/t/{}", proxy.port, proxy.token))
}

struct StreamProxy {
    port: u16,
    token: String,
}

/// Random per-process secret: the proxy serves private downloads and open
/// forwarding, so every request must prove it comes from the app itself.
/// (A page in the capability-less dom-renderer webview can reach 127.0.0.1
/// but never learns this token.)
fn generate_proxy_token() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::getrandom(&mut bytes).map_err(|e| format!("proxy token: {e}"))?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

/// Constant-time byte comparison for the auth token.
fn token_eq(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Every non-OPTIONS request must be `/t/<token>/<route>`.
fn request_authorized(request_url: &str, token: &str) -> bool {
    let path = request_url.split('?').next().unwrap_or("");
    let mut segments = path.split('/');
    segments.next(); // empty part before the leading '/'
    let prefix = segments.next().unwrap_or("");
    let supplied = segments.next().unwrap_or("");
    let route = segments.next().unwrap_or("");
    prefix == "t" && token_eq(supplied, token) && !route.is_empty()
}

/// Ephemeral localhost HTTP proxy that streams media with custom headers (e.g.
/// a required Referer) and forwards Range so the <video> can seek.
/// Bound to 127.0.0.1 on an ephemeral port; started on first use. Startup
/// errors stay recoverable so the app can still use raw media URLs.
fn stream_proxy(downloads_root: PathBuf) -> Result<StreamProxy, String> {
    static PROXY: OnceLock<StdMutex<Option<StreamProxy>>> = OnceLock::new();
    let proxy = PROXY.get_or_init(|| StdMutex::new(None));
    let mut current = proxy
        .lock()
        .map_err(|_| "stream proxy lock poisoned".to_string())?;
    if let Some(proxy) = current.as_ref() {
        return Ok(StreamProxy {
            port: proxy.port,
            token: proxy.token.clone(),
        });
    }

    let server =
        tiny_http::Server::http("127.0.0.1:0").map_err(|e| format!("bind stream proxy: {e}"))?;
    let port = server
        .server_addr()
        .to_ip()
        .ok_or_else(|| "stream proxy address is not an IP address".to_string())?
        .port();
    let token = generate_proxy_token()?;
    // No total timeout on the proxy — a 122MB stream must not be aborted
    // mid-download like the 15s fetch_url client would. The async client's
    // per-read timeout instead drops connections that go silent (a stalled
    // segment), so the player errors and retries quickly.
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .map_err(|e| format!("build stream proxy runtime: {e}"))?;
    let client = reqwest::Client::builder()
        .dns_resolver(Arc::new(PublicDnsResolver))
        .redirect(public_redirect_policy())
        .connect_timeout(std::time::Duration::from_secs(10))
        .read_timeout(std::time::Duration::from_secs(15))
        .build()
        .map_err(|e| format!("build stream proxy client: {e}"))?;
    let serve_token = token.clone();
    let _stream_proxy = std::thread::Builder::new()
        .name("woyomi-stream-proxy".to_string())
        .spawn(move || serve_streams(server, downloads_root, Arc::new(runtime), client, serve_token, port))
        .map_err(|e| format!("start stream proxy: {e}"))?;
    *current = Some(StreamProxy {
        port,
        token: token.clone(),
    });
    Ok(StreamProxy { port, token })
}

/// Upper bound on concurrent proxy request threads: an unbounded spawn-per-
/// request lets a local caller exhaust memory via many large buffering bodies.
static ACTIVE_PROXY_REQUESTS: AtomicUsize = AtomicUsize::new(0);
const MAX_PROXY_REQUESTS: usize = 16;

struct ActiveProxyRequest;

impl Drop for ActiveProxyRequest {
    fn drop(&mut self) {
        ACTIVE_PROXY_REQUESTS.fetch_sub(1, Ordering::SeqCst);
    }
}

fn allowed_cors_origin(request: &tiny_http::Request) -> Option<String> {
    let origin = request
        .headers()
        .iter()
        .find(|h| h.field.equiv("Origin"))?
        .value
        .as_str()
        .trim();
    if matches!(
        origin,
        "tauri://localhost"
            | "http://tauri.localhost"
            | "https://tauri.localhost"
            | "http://localhost:1420"
            | "http://127.0.0.1:1420"
    ) {
        return Some(origin.to_string());
    }
    if cfg!(debug_assertions) {
        if let Ok(parsed) = url::Url::parse(origin) {
            if parsed.scheme() == "http" && matches!(parsed.host_str(), Some("localhost" | "127.0.0.1")) {
                return Some(origin.to_string());
            }
        }
    }
    None
}

fn push_proxy_security_headers(
    headers: &mut Vec<tiny_http::Header>,
    cors_origin: Option<&str>,
) -> Result<(), String> {
    headers.push(response_header("X-Content-Type-Options", "nosniff")?);
    headers.push(response_header(
        "Content-Security-Policy",
        "default-src 'none'; sandbox",
    )?);
    if let Some(origin) = cors_origin {
        headers.push(response_header("Access-Control-Allow-Origin", origin)?);
        headers.push(response_header("Vary", "Origin")?);
        headers.push(response_header(
            "Access-Control-Expose-Headers",
            "Content-Length, Content-Range, Accept-Ranges",
        )?);
    }
    Ok(())
}

fn respond_with_status(
    request: tiny_http::Request,
    status: u16,
    cors_origin: Option<&str>,
) -> Result<(), String> {
    let mut headers = Vec::new();
    push_proxy_security_headers(&mut headers, cors_origin)?;
    let mut response = tiny_http::Response::empty(status);
    for hdr in headers {
        response = response.with_header(hdr);
    }
    request
        .respond(response)
        .map_err(|e| format!("respond: {e}"))
}

fn registrable_site_key(hostname: &str) -> Option<String> {
    const MULTI_PART_SLDS: &[&str] = &["ac", "co", "com", "edu", "gob", "gov", "mil", "net", "nom", "org"];
    let host = hostname.trim_end_matches('.').to_ascii_lowercase();
    if host.is_empty() || IpAddr::from_str(host.trim_start_matches('[').trim_end_matches(']')).is_ok() {
        return None;
    }
    let parts: Vec<&str> = host.split('.').collect();
    if parts.len() < 2 {
        return None;
    }
    let tld = *parts.last()?;
    let sld = parts[parts.len() - 2];
    if parts.len() >= 3 && tld.len() == 2 && MULTI_PART_SLDS.contains(&sld) {
        Some(parts[parts.len() - 3..].join("."))
    } else {
        Some(parts[parts.len() - 2..].join("."))
    }
}

fn is_same_site_url(candidate: &url::Url, reference: &url::Url) -> bool {
    if candidate.origin() == reference.origin() {
        return true;
    }
    let Some(host_a) = candidate.host_str() else {
        return false;
    };
    let Some(host_b) = reference.host_str() else {
        return false;
    };
    match (registrable_site_key(host_a), registrable_site_key(host_b)) {
        (Some(a), Some(b)) => a == b,
        _ => false,
    }
}

fn is_hls_playlist(target: &url::Url, content_type: Option<&str>) -> bool {
    if let Some(ct) = content_type {
        let mime = ct.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
        if mime == "application/vnd.apple.mpegurl" || mime == "application/x-mpegurl" {
            return true;
        }
    }
    target.path().to_ascii_lowercase().ends_with(".m3u8")
}

/// Rewrite HLS playlist URIs (relative and same-site absolute http/https) so
/// native HLS players (iOS/macOS WKWebView) and multi-CDN streams stay routed
/// through the authenticated localhost proxy without forwarding caller headers
/// to unrelated third-party origins or triggering client double-rewriting.
fn rewrite_hls_playlist_native(
    playlist: &str,
    target_url: &url::Url,
    port: u16,
    token: &str,
    headers_param: Option<&str>,
) -> String {
    let wrap = |uri: &str| -> String {
        let resolved = match url::Url::parse(uri) {
            Ok(abs) => abs,
            Err(_) => match target_url.join(uri) {
                Ok(joined) => joined,
                Err(_) => return uri.to_string(),
            },
        };
        if !matches!(resolved.scheme(), "http" | "https") {
            return uri.to_string();
        }
        if !is_same_site_url(&resolved, target_url) {
            return uri.to_string();
        }
        let mut ser = url::form_urlencoded::Serializer::new(String::new());
        ser.append_pair("url", resolved.as_str());
        if let Some(hdrs) = headers_param {
            ser.append_pair("headers", hdrs);
        }
        format!("http://127.0.0.1:{port}/t/{token}/stream?{}", ser.finish())
    };

    playlist
        .split('\n')
        .map(|line| {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                return line.to_string();
            }
            if trimmed.starts_with('#') {
                // Rewrite URI="..." attributes (EXT-X-MAP, EXT-X-KEY, EXT-X-MEDIA, ...)
                let mut out = String::with_capacity(line.len());
                let mut rest = line;
                while let Some(idx) = rest.find("URI=\"") {
                    out.push_str(&rest[..idx + 5]);
                    let after = &rest[idx + 5..];
                    if let Some(end_quote) = after.find('"') {
                        let uri = &after[..end_quote];
                        if uri.is_empty() {
                            out.push('"');
                        } else {
                            out.push_str(&wrap(uri));
                            out.push('"');
                        }
                        rest = &after[end_quote + 1..];
                    } else {
                        out.push_str(after);
                        rest = "";
                        break;
                    }
                }
                out.push_str(rest);
                return out;
            }
            wrap(trimmed)
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn serve_streams(
    server: tiny_http::Server,
    downloads_root: PathBuf,
    runtime: Arc<tokio::runtime::Runtime>,
    client: reqwest::Client,
    token: String,
    port: u16,
) {
    for request in server.incoming_requests() {
        let client = client.clone();
        let runtime = runtime.clone();
        let downloads_root = downloads_root.clone();
        let token = token.clone();
        if ACTIVE_PROXY_REQUESTS.fetch_add(1, Ordering::SeqCst) >= MAX_PROXY_REQUESTS {
            ACTIVE_PROXY_REQUESTS.fetch_sub(1, Ordering::SeqCst);
            let cors_origin = allowed_cors_origin(&request);
            let _ = respond_with_status(request, 503, cors_origin.as_deref());
            continue;
        }
        // Construct the guard BEFORE spawning so the concurrency slot is still
        // released if `std::thread::Builder::spawn` fails.
        let active = ActiveProxyRequest;
        if let Err(error) = std::thread::Builder::new().spawn(move || {
            let _active = active;
            let result = if matches!(request.method(), tiny_http::Method::Options) {
                respond_stream_preflight(request)
            } else if !matches!(
                request.method(),
                tiny_http::Method::Get | tiny_http::Method::Head
            ) {
                let cors_origin = allowed_cors_origin(&request);
                respond_with_status(request, 405, cors_origin.as_deref())
            } else if !request_authorized(request.url(), &token) {
                respond_empty(request, 401)
            } else if request.url().starts_with(&format!("/t/{token}/offline/")) {
                serve_offline(&downloads_root, &token, request)
            } else if request.url().starts_with(&format!("/t/{token}/covers/")) {
                serve_cover(&downloads_root, &token, request)
            } else if request.url().starts_with(&format!("/t/{token}/stream")) {
                proxy_one(runtime, &client, port, &token, request)
            } else {
                respond_empty(request, 404)
            };
            if let Err(error) = result {
                eprintln!("stream proxy: {error}");
            }
        }) {
            eprintln!("stream proxy: failed to spawn worker thread: {error}");
        }
    }
}

fn serve_cover(downloads_root: &Path, token: &str, request: tiny_http::Request) -> Result<(), String> {
    let cors_origin = allowed_cors_origin(&request);
    let is_head = matches!(request.method(), tiny_http::Method::Head);
    if !matches!(
        request.method(),
        tiny_http::Method::Get | tiny_http::Method::Head
    ) {
        return respond_with_status(request, 405, cors_origin.as_deref());
    }
    let parsed = match url::Url::parse(&format!("http://127.0.0.1{}", request.url())) {
        Ok(parsed) => parsed,
        Err(_) => return respond_empty(request, 404),
    };
    let mut segments = match parsed.path_segments() {
        Some(segments) => segments,
        None => return respond_empty(request, 404),
    };
    if segments.next() != Some("t") || segments.next() != Some(token) {
        return respond_empty(request, 401);
    }
    if segments.next() != Some("covers") {
        return respond_empty(request, 404);
    }
    let Some(hash) = segments.next() else {
        return respond_empty(request, 404);
    };
    if segments.next().is_some() || validate_cover_hash(hash).is_err() {
        return respond_empty(request, 404);
    }

    let covers_root = downloads_root
        .parent()
        .ok_or("resolve covers root")?
        .join("covers");
    let image_path = covers_root.join(hash);
    let file = match std::fs::File::open(image_path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return respond_empty(request, 404)
        }
        Err(error) => return Err(format!("open cached cover: {error}")),
    };
    let content_type = std::fs::read_to_string(covers_root.join(format!("{hash}.type")))
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| value.to_ascii_lowercase().starts_with("image/") && allowed_content_type(value))
        .unwrap_or_else(|| "image/jpeg".to_string());
    let length = file
        .metadata()
        .map_err(|e| format!("stat cached cover: {e}"))?
        .len();
    let mut headers = vec![
        response_header("Content-Type", &content_type)?,
        response_header("Cache-Control", "private, max-age=86400")?,
    ];
    push_proxy_security_headers(&mut headers, cors_origin.as_deref())?;
    if is_head {
        let mut response = tiny_http::Response::empty(200);
        for hdr in headers {
            response = response.with_header(hdr);
        }
        return request
            .respond(response)
            .map_err(|e| format!("respond: {e}"));
    }
    let Ok(data_len) = usize::try_from(length) else {
        return respond_with_status(request, 413, cors_origin.as_deref());
    };
    let response = tiny_http::Response::new(
        tiny_http::StatusCode(200),
        headers,
        file,
        Some(data_len),
        None,
    )
    .with_chunked_threshold(usize::MAX);
    request
        .respond(response)
        .map_err(|e| format!("respond: {e}"))
}

/// Only content-fetch headers may be forwarded upstream. Framing/host headers
/// would corrupt the request or impersonate the upstream; authorization must
/// never leave the app. Plugins legitimately need Referer/Cookie/User-Agent
/// for hotlink-protected media.
const ALLOWED_PROXY_HEADERS: &[&str] = &[
    "referer",
    "cookie",
    "user-agent",
    "accept",
    "accept-language",
    "origin",
];

fn proxy_one(
    runtime: Arc<tokio::runtime::Runtime>,
    client: &reqwest::Client,
    port: u16,
    token: &str,
    request: tiny_http::Request,
) -> Result<(), String> {
    let cors_origin = allowed_cors_origin(&request);
    let is_head = matches!(request.method(), tiny_http::Method::Head);
    // tiny_http gives the path+query (relative); parse against a dummy base so
    // the query string (url + headers) is reachable.
    let parsed = match url::Url::parse(&format!("http://127.0.0.1{}", request.url())) {
        Ok(parsed) => parsed,
        Err(_) => return respond_with_status(request, 400, cors_origin.as_deref()),
    };
    let expected_path = format!("/t/{token}/stream");
    if parsed.path() != expected_path.as_str() {
        return respond_with_status(request, 404, cors_origin.as_deref());
    }
    let Some(target_raw) = parsed
        .query_pairs()
        .find(|(k, _)| k == "url")
        .map(|(_, v)| v.into_owned())
    else {
        return respond_with_status(request, 400, cors_origin.as_deref());
    };
    let target_url = match validate_target_url(&target_raw, false) {
        Ok(url) => url,
        Err(_) => return respond_with_status(request, 400, cors_origin.as_deref()),
    };
    let headers_param = parsed
        .query_pairs()
        .find(|(k, _)| k == "headers")
        .map(|(_, v)| v.into_owned());
    let headers = match headers_param
        .as_deref()
        .map(serde_json::from_str::<HashMap<String, String>>)
        .transpose()
    {
        Ok(parsed) => parsed.unwrap_or_default(),
        Err(_) => return respond_with_status(request, 400, cors_origin.as_deref()),
    };

    let mut builder = if is_head {
        client.head(target_url.clone())
    } else {
        client.get(target_url.clone())
    };
    for (k, v) in headers {
        if !ALLOWED_PROXY_HEADERS.contains(&k.to_ascii_lowercase().as_str()) {
            continue;
        }
        builder = builder.header(k, v);
    }
    // Forward Range so seeking works on the proxy URL.
    if let Some(range) = request.headers().iter().find(|h| h.field.equiv("Range")) {
        let value = range.value.as_str().to_string();
        if !value.is_empty() {
            builder = builder.header("Range", value);
        }
    }

    let mut resp = match runtime.block_on(async { builder.send().await }) {
        Ok(resp) => resp,
        Err(error) => {
            eprintln!("stream proxy: upstream request failed: {error}");
            return respond_with_status(request, 502, cors_origin.as_deref());
        }
    };
    let status = resp.status();

    let mut base_headers = Vec::new();
    push_proxy_security_headers(&mut base_headers, cors_origin.as_deref())?;

    let upstream_content_type = resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    let safe_ct = upstream_content_type
        .as_deref()
        .filter(|ct| allowed_content_type(ct))
        .unwrap_or("application/octet-stream");
    base_headers.push(response_header("Content-Type", safe_ct)?);

    // Forward range headers so the media element can seek.
    // `Content-Length` is intentionally not forwarded: tiny_http derives
    // framing from the body length handed to `with_data` (a manual header is
    // dropped there), so the upstream length is passed explicitly per
    // response below and tiny_http emits the header itself.
    for name in ["content-range", "accept-ranges"] {
        if let Some(v) = resp.headers().get(name) {
            if let Ok(s) = v.to_str() {
                if let Ok(hdr) = tiny_http::Header::from_bytes(name.as_bytes(), s.as_bytes()) {
                    base_headers.push(hdr);
                }
            }
        }
    }

    let mut response = tiny_http::Response::empty(status.as_u16())
        // Large known-length bodies must keep `Content-Length` framing:
        // tiny_http switches anything past the chunked threshold (32 KiB by
        // default) to `Transfer-Encoding: chunked`, which leaves media
        // elements with an infinite duration and an unseekable timeline.
        .with_chunked_threshold(usize::MAX);
    for hdr in base_headers {
        response = response.with_header(hdr);
    }

    if is_head {
        return request
            .respond(response)
            .map_err(|e| format!("respond: {e}"));
    }

    let final_url = resp.url().clone();
    let rewrite_hls = status.is_success() && is_hls_playlist(&final_url, upstream_content_type.as_deref());

    // Small responses (playlists, media segments) are read fully before
    // responding: if the upstream goes silent, the player gets a clean 502 it
    // can retry immediately instead of a truncated 200 left hanging on the
    // keep-alive socket. Large bodies stream immediately; unknown-sized bodies
    // are probed up to the limit first.
    const BUFFER_LIMIT: u64 = 12 * 1024 * 1024;
    let mut prefix: Vec<u8> = Vec::new();
    match resp.content_length() {
        Some(length) if length <= BUFFER_LIMIT => {
            let body = match runtime.block_on(resp.bytes()) {
                Ok(body) => body,
                Err(error) => {
                    eprintln!("stream proxy: upstream body stalled: {error}");
                    return respond_with_status(request, 502, cors_origin.as_deref());
                }
            };
            let payload: Vec<u8> = if rewrite_hls {
                if let Ok(text) = std::str::from_utf8(&body) {
                    rewrite_hls_playlist_native(text, &final_url, port, token, headers_param.as_deref())
                        .into_bytes()
                } else {
                    body.to_vec()
                }
            } else {
                body.to_vec()
            };
            let length = payload.len();
            return request
                .respond(response.with_data(std::io::Cursor::new(payload), Some(length)))
                .map_err(|e| format!("respond: {e}"));
        }
        Some(_) => {}
        None => {
            let mut failure: Option<reqwest::Error> = None;
            while prefix.len() < BUFFER_LIMIT as usize {
                match runtime.block_on(resp.chunk()) {
                    Ok(Some(chunk)) => {
                        if !chunk.is_empty() {
                            prefix.extend_from_slice(&chunk);
                        }
                    }
                    Ok(None) => break,
                    Err(error) => {
                        failure = Some(error);
                        break;
                    }
                }
            }
            if let Some(error) = failure {
                eprintln!("stream proxy: upstream body stalled: {error}");
                return respond_with_status(request, 502, cors_origin.as_deref());
            }
            if prefix.len() < BUFFER_LIMIT as usize {
                let payload = if rewrite_hls {
                    if let Ok(text) = std::str::from_utf8(&prefix) {
                        rewrite_hls_playlist_native(text, &final_url, port, token, headers_param.as_deref())
                            .into_bytes()
                    } else {
                        prefix
                    }
                } else {
                    prefix
                };
                let length = payload.len();
                return request
                    .respond(response.with_data(std::io::Cursor::new(payload), Some(length)))
                    .map_err(|e| format!("respond: {e}"));
            }
        }
    }

    // Pull async body chunks on this (blocking) proxy thread. A silent upstream
    // makes `chunk()` fail after the client's read timeout, which aborts the
    // response so the player can retry instead of spinning forever. Any bytes
    // probed above are served from `pending` first.
    struct UpstreamBody {
        runtime: Arc<tokio::runtime::Runtime>,
        response: reqwest::Response,
        pending: Vec<u8>,
        offset: usize,
    }
    impl Read for UpstreamBody {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            while self.offset >= self.pending.len() {
                self.pending.clear();
                self.offset = 0;
                let chunk = self
                    .runtime
                    .block_on(self.response.chunk())
                    .map_err(std::io::Error::other)?;
                match chunk {
                    Some(bytes) if bytes.is_empty() => continue,
                    Some(bytes) => self.pending.extend_from_slice(&bytes),
                    None => return Ok(0),
                }
            }
            let available = &self.pending[self.offset..];
            let length = available.len().min(buf.len());
            buf[..length].copy_from_slice(&available[..length]);
            self.offset += length;
            Ok(length)
        }
    }

    // A known upstream length rides along as the body length so the response
    // keeps `Content-Length` framing (see the threshold above). Without it
    // the player sees an infinite duration and seeks hang forever.
    let total = resp
        .content_length()
        .and_then(|length| usize::try_from(length).ok());
    let stream = UpstreamBody {
        runtime,
        response: resp,
        pending: prefix,
        offset: 0,
    };
    request
        .respond(response.with_data(stream, total))
        .map_err(|e| format!("respond: {e}"))
}

fn serve_offline(
    downloads_root: &Path,
    token: &str,
    request: tiny_http::Request,
) -> Result<(), String> {
    let cors_origin = allowed_cors_origin(&request);
    let is_head = matches!(request.method(), tiny_http::Method::Head);
    if !matches!(
        request.method(),
        tiny_http::Method::Get | tiny_http::Method::Head
    ) {
        return respond_with_status(request, 405, cors_origin.as_deref());
    }

    let parsed = match url::Url::parse(&format!("http://127.0.0.1{}", request.url())) {
        Ok(parsed) => parsed,
        Err(_) => return respond_empty(request, 404),
    };
    let mut segments = match parsed.path_segments() {
        Some(segments) => segments,
        None => return respond_empty(request, 404),
    };
    if segments.next() != Some("t") || segments.next() != Some(token) {
        return respond_empty(request, 401);
    }
    if segments.next() != Some("offline") {
        return respond_empty(request, 404);
    }
    let Some(file_id) = segments.next() else {
        return respond_empty(request, 404);
    };
    let Some(index) = segments.next().and_then(|value| value.parse::<u32>().ok()) else {
        return respond_empty(request, 404);
    };
    if segments.next().is_some() || validate_file_id(file_id).is_err() {
        return respond_empty(request, 404);
    }

    let path = downloads_root.join(file_id).join(index.to_string());
    let mut file = match std::fs::File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return respond_empty(request, 404)
        }
        Err(error) => return Err(format!("open offline file: {error}")),
    };
    let metadata = file
        .metadata()
        .map_err(|e| format!("stat offline file: {e}"))?;
    if !metadata.is_file() {
        return respond_empty(request, 404);
    }
    let file_len = metadata.len();
    let range_header = request
        .headers()
        .iter()
        .find(|header| header.field.equiv("Range"))
        .map(|header| header.value.as_str());
    let (status, start, end) = match range_header {
        Some(value) => match parse_range(value, file_len) {
            RangeOutcome::Satisfiable(start, end) => (206, start, end),
            RangeOutcome::Unsatisfiable => {
                return respond_range_not_satisfiable(request, file_len, cors_origin.as_deref())
            }
            // Malformed or multi-range requests are ignored per RFC 7233
            // (players probe with both and mishandle a 416 here).
            RangeOutcome::Ignore => {
                if file_len > 0 {
                    (200, 0, file_len - 1)
                } else {
                    (200, 0, 0)
                }
            }
        },
        None if file_len > 0 => (200, 0, file_len - 1),
        None => (200, 0, 0),
    };
    let content_len = if file_len == 0 { 0 } else { end - start + 1 };
    if start > 0 && !is_head {
        file.seek(std::io::SeekFrom::Start(start))
            .map_err(|e| format!("seek offline file: {e}"))?;
    }

    let content_type = parsed
        .query_pairs()
        .find(|(key, _)| key == "type")
        .map(|(_, value)| value.into_owned())
        .filter(|value| allowed_content_type(value))
        .unwrap_or_else(|| "application/octet-stream".to_string());
    let mut headers = vec![
        response_header("Content-Type", &content_type)?,
        response_header("Accept-Ranges", "bytes")?,
    ];
    if status == 206 {
        headers.push(response_header(
            "Content-Range",
            &format!("bytes {start}-{end}/{file_len}"),
        )?);
    }
    push_proxy_security_headers(&mut headers, cors_origin.as_deref())?;
    if is_head {
        let mut response = tiny_http::Response::empty(status);
        for hdr in headers {
            response = response.with_header(hdr);
        }
        return request
            .respond(response)
            .map_err(|e| format!("respond: {e}"));
    }
    let Ok(data_length) = usize::try_from(content_len) else {
        return respond_with_status(request, 413, cors_origin.as_deref());
    };
    let response = tiny_http::Response::new(
        tiny_http::StatusCode(status),
        headers,
        file.take(content_len),
        Some(data_length),
        None,
    )
    .with_chunked_threshold(usize::MAX);
    request
        .respond(response)
        .map_err(|e| format!("respond: {e}"))
}

fn response_header(name: &str, value: &str) -> Result<tiny_http::Header, String> {
    tiny_http::Header::from_bytes(name.as_bytes(), value.as_bytes())
        .map_err(|_| format!("invalid {name} header"))
}

fn respond_stream_preflight(request: tiny_http::Request) -> Result<(), String> {
    let cors_origin = allowed_cors_origin(&request);
    let mut response = tiny_http::Response::empty(204)
        .with_header(response_header(
            "Access-Control-Allow-Methods",
            "GET, HEAD, OPTIONS",
        )?)
        .with_header(response_header("Access-Control-Allow-Headers", "Range")?);
    if let Some(origin) = cors_origin {
        response = response
            .with_header(response_header("Access-Control-Allow-Origin", &origin)?)
            .with_header(response_header("Vary", "Origin")?);
    }
    request
        .respond(response)
        .map_err(|e| format!("respond: {e}"))
}

fn respond_empty(request: tiny_http::Request, status: u16) -> Result<(), String> {
    request
        .respond(tiny_http::Response::empty(status))
        .map_err(|e| format!("respond: {e}"))
}

fn respond_range_not_satisfiable(
    request: tiny_http::Request,
    file_len: u64,
    cors_origin: Option<&str>,
) -> Result<(), String> {
    let mut headers = vec![
        response_header("Content-Range", &format!("bytes */{file_len}"))?,
        response_header("Accept-Ranges", "bytes")?,
    ];
    push_proxy_security_headers(&mut headers, cors_origin)?;
    let mut response = tiny_http::Response::empty(416);
    for hdr in headers {
        response = response.with_header(hdr);
    }
    request
        .respond(response)
        .map_err(|e| format!("respond: {e}"))
}

#[derive(Debug, PartialEq, Eq)]
enum RangeOutcome {
    Satisfiable(u64, u64),
    /// Well-formed but beyond EOF: answer 416.
    Unsatisfiable,
    /// Malformed or multi-range: ignore the header and serve 200 (RFC 7233).
    Ignore,
}

fn parse_range(value: &str, file_len: u64) -> RangeOutcome {
    let Some((unit, range)) = value.trim().split_once('=') else {
        return RangeOutcome::Ignore;
    };
    if !unit.trim().eq_ignore_ascii_case("bytes") {
        return RangeOutcome::Ignore;
    }
    let range = range.trim();
    if range.contains(',') {
        return RangeOutcome::Ignore;
    }
    let Some((start_str, end_str)) = range.split_once('-') else {
        return RangeOutcome::Ignore;
    };
    let start_str = start_str.trim();
    let end_str = end_str.trim();
    if start_str.is_empty() {
        let Ok(suffix) = end_str.parse::<u64>() else {
            return RangeOutcome::Ignore;
        };
        if suffix == 0 || file_len == 0 {
            return RangeOutcome::Unsatisfiable;
        }
        return RangeOutcome::Satisfiable(file_len.saturating_sub(suffix), file_len - 1);
    }

    let Ok(start) = start_str.parse::<u64>() else {
        return RangeOutcome::Ignore;
    };
    let parsed_end = if end_str.is_empty() {
        None
    } else {
        let Ok(end) = end_str.parse::<u64>() else {
            return RangeOutcome::Ignore;
        };
        if end < start {
            return RangeOutcome::Ignore;
        }
        Some(end)
    };
    if file_len == 0 || start >= file_len {
        return RangeOutcome::Unsatisfiable;
    }
    let end = parsed_end.map_or(file_len - 1, |e| e.min(file_len - 1));
    RangeOutcome::Satisfiable(start, end)
}

/// Content types the offline file server will serve verbatim. Anything else
/// falls back to `application/octet-stream`: active document types (html, xhtml,
/// svg, xml, script, pdf) must never be served from the localhost origin, while
/// every media/manifest type the player and reader use stays allowed.
fn allowed_content_type(value: &str) -> bool {
    if value.is_empty() || !value.is_ascii() || value.bytes().any(|byte| byte.is_ascii_control()) {
        return false;
    }
    let mime = value
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if mime.is_empty() || !mime.contains('/') {
        return false;
    }
    if let Some(kind) = mime.strip_prefix("image/") {
        return kind != "svg+xml";
    }
    if mime.starts_with("video/") || mime.starts_with("audio/") {
        return true;
    }
    matches!(
        mime.as_str(),
        "text/plain"
            | "text/vtt"
            | "application/octet-stream"
            | "application/x-mpegurl"
            | "application/vnd.apple.mpegurl"
            | "application/dash+xml"
    )
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let dom_renderer = Arc::new(DomRenderer::new());
    #[cfg(target_os = "android")]
    GLOBAL_DOM_RENDERER.set(dom_renderer.clone()).ok();
    let dns_resolver = Arc::new(PublicDnsResolver);
    tauri::Builder::default()
        .plugin(navigation_guard_plugin())
        .plugin(tauri_plugin_sql::Builder::default().build())
        .manage(AppState {
            client: reqwest::Client::builder()
                .user_agent("woyomi/0.1 (+native)")
                .dns_resolver(dns_resolver.clone())
                .redirect(public_redirect_policy())
                .timeout(std::time::Duration::from_secs(15))
                .build()
                .expect("failed to build http client"),
            no_redirect_client: reqwest::Client::builder()
                .user_agent("woyomi/0.1 (+native)")
                .dns_resolver(dns_resolver.clone())
                .timeout(std::time::Duration::from_secs(15))
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .expect("failed to build no-redirect http client"),
            trusted_client: reqwest::Client::builder()
                .user_agent("woyomi/0.1 (+native)")
                .timeout(std::time::Duration::from_secs(15))
                .build()
                .expect("failed to build trusted http client"),
            trusted_no_redirect_client: reqwest::Client::builder()
                .user_agent("woyomi/0.1 (+native)")
                .timeout(std::time::Duration::from_secs(15))
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .expect("failed to build trusted no-redirect http client"),
            download_client: reqwest::Client::builder()
                .user_agent("woyomi/0.1 (+native)")
                .dns_resolver(dns_resolver.clone())
                .redirect(public_redirect_policy())
                .connect_timeout(std::time::Duration::from_secs(15))
                .read_timeout(std::time::Duration::from_secs(60))
                .build()
                .expect("failed to build download client"),
            segment_client: reqwest::Client::builder()
                .user_agent("woyomi/0.1 (+native)")
                .dns_resolver(dns_resolver)
                .redirect(reqwest::redirect::Policy::none())
                .connect_timeout(std::time::Duration::from_secs(15))
                .read_timeout(std::time::Duration::from_secs(60))
                .build()
                .expect("failed to build segment download client"),
            jobs: Arc::new(Mutex::new(HashMap::new())),
            dom_renderer: dom_renderer.clone(),
        })
        .setup(move |app| Ok(setup_dom_renderer(app, dom_renderer.clone())?))
        .invoke_handler(tauri::generate_handler![
            fetch_url,
            start_download_asset,
            start_download_segments,
            download_asset_status,
            cancel_download_asset,
            remove_download_files,
            cleanup_downloads,
            stream_proxy_base,
            cache_cover_image,
            remove_cached_cover
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    #[tokio::test]
    async fn decodes_bounded_fetch_bodies_with_charset_and_bom() {
        let content_type = reqwest::header::HeaderValue::from_static("text/html; charset=windows-1252");
        assert_eq!(
            super::decode_fetch_body(vec![b'c', b'a', b'f', 0xe9], Some(&content_type)).await.unwrap(),
            "café"
        );
        assert_eq!(
            super::decode_fetch_body(vec![0xef, 0xbb, 0xbf, b'a'], None).await.unwrap(),
            "a"
        );
    }

    #[tokio::test]
    async fn cleanup_preserves_unknown_downloads_with_empty_or_partial_keep_lists() {
        let root = std::env::temp_dir().join(format!(
            "woyomi-cleanup-{}", super::generate_proxy_token().unwrap()
        ));
        for name in ["known", "unknown"] {
            let directory = root.join(name);
            tokio::fs::create_dir_all(&directory).await.unwrap();
            tokio::fs::write(directory.join("0"), b"offline").await.unwrap();
            tokio::fs::write(directory.join("1.part"), b"partial").await.unwrap();
        }
        super::cleanup_downloads_at(&root, &[]).await.unwrap();
        assert!(root.join("unknown/0").exists());
        assert!(root.join("known/1.part").exists());
        super::cleanup_downloads_at(&root, &["known".to_string()]).await.unwrap();
        assert!(root.join("known/0").exists());
        assert!(!root.join("known/1.part").exists());
        assert!(root.join("unknown/0").exists());
        assert!(root.join("unknown/1.part").exists());
        tokio::fs::remove_dir_all(root).await.unwrap();
    }

    use super::{
        allowed_content_type, dom_selector_script, dom_snapshot_script, is_allowed_main_navigation,
        is_private_host, parse_range, push_response_header, request_authorized,
        rewrite_hls_playlist_native, token_eq, validate_cover_hash, validate_file_id, DomRenderer,
        RangeOutcome,
    };

    #[test]
    fn joins_duplicate_response_headers() {
        let mut headers = std::collections::HashMap::new();
        push_response_header(&mut headers, "set-cookie", "a=1; Path=/");
        push_response_header(&mut headers, "set-cookie", "b=2; Path=/");
        push_response_header(&mut headers, "content-type", "text/plain");
        push_response_header(&mut headers, "content-type", "text/plain");
        assert_eq!(headers.get("set-cookie").map(String::as_str), Some("a=1; Path=/\nb=2; Path=/"));
        assert_eq!(headers.get("content-type").map(String::as_str), Some("text/plain\ntext/plain"));
    }

    #[test]
    fn serializes_dom_wait_selector_safely() {
        assert!(dom_selector_script(".entry[data-id='42']")
            .contains("querySelector(\".entry[data-id='42']\")"));
        assert!(!dom_snapshot_script().contains("Promise"));
    }

    #[test]
    fn completes_the_active_job_without_a_started_event() {
        let renderer = DomRenderer::new();
        let (id, _receiver) = renderer.begin(None);

        assert_eq!(renderer.navigation_finished(), Some((id, None)));
        assert!(renderer.navigation_finished().is_none());
    }

    #[test]
    fn validates_opaque_file_ids() {
        for valid in ["a", "ABC-123", "0"] {
            assert!(validate_file_id(valid).is_ok(), "{valid}");
        }
        for invalid in ["", "a_b", "../a", "a/b", "é", "a.b"] {
            assert!(validate_file_id(invalid).is_err(), "{invalid}");
        }
    }

    #[test]
    fn validates_cover_hashes() {
        assert!(validate_cover_hash(&"a".repeat(64)).is_ok());
        for invalid in ["", "a", &"g".repeat(64), &"a".repeat(63)] {
            assert!(validate_cover_hash(invalid).is_err(), "{invalid}");
        }
    }

    #[test]
    fn parses_single_byte_ranges() {
        assert_eq!(parse_range("bytes=2-5", 10), RangeOutcome::Satisfiable(2, 5));
        assert_eq!(parse_range("BYTES=2-5", 10), RangeOutcome::Satisfiable(2, 5));
        assert_eq!(parse_range("bytes=7-", 10), RangeOutcome::Satisfiable(7, 9));
        assert_eq!(parse_range("bytes=-3", 10), RangeOutcome::Satisfiable(7, 9));
        assert_eq!(parse_range("bytes=-20", 10), RangeOutcome::Satisfiable(0, 9));
        assert_eq!(parse_range("bytes=2-20", 10), RangeOutcome::Satisfiable(2, 9));

        // Malformed and multi-range probes are ignored (serve 200) per RFC 7233.
        for ignored in ["items=0-1", "bytes=", "bytes=1", "bytes=5-2", "bytes=0-1,3-4", "bytes=x-y"] {
            assert_eq!(parse_range(ignored, 10), RangeOutcome::Ignore, "{ignored}");
        }
        // Well-formed but beyond EOF is the only 416 case.
        for unsatisfiable in ["bytes=10-", "bytes=-0"] {
            assert_eq!(parse_range(unsatisfiable, 10), RangeOutcome::Unsatisfiable, "{unsatisfiable}");
        }
        assert_eq!(parse_range("bytes=0-", 0), RangeOutcome::Unsatisfiable);
    }

    #[test]
    fn authorizes_only_matching_proxy_tokens() {
        assert!(request_authorized("/t/abc123/stream?url=x", "abc123"));
        assert!(request_authorized("/t/abc123/offline/f/0?type=image%2Fpng", "abc123"));
        assert!(!request_authorized("/t/wrong/stream?url=x", "abc123"));
        assert!(!request_authorized("/stream?url=x", "abc123"));
        assert!(!request_authorized("/t/abc123", "abc123"));
        assert!(!request_authorized("", "abc123"));
        assert!(token_eq("abc123", "abc123"));
        assert!(!token_eq("abc123", "abc124"));
        assert!(!token_eq("abc123", "abc12"));
    }

    #[test]
    fn gates_offline_content_types() {
        for allowed in [
            "image/jpeg",
            "image/png; charset=binary",
            "video/mp4",
            "audio/mpeg",
            "text/plain",
            "text/vtt",
            "application/octet-stream",
            "application/vnd.apple.mpegurl",
            "application/dash+xml",
        ] {
            assert!(allowed_content_type(allowed), "{allowed}");
        }
        for blocked in [
            "text/html",
            "application/xhtml+xml",
            "image/svg+xml",
            "text/xml",
            "application/xml",
            "application/pdf",
            "text/javascript",
            "",
            "nonsense",
            "text/html\u{7}x",
        ] {
            assert!(!allowed_content_type(blocked), "{blocked}");
        }
    }

    #[test]
    fn blocks_private_and_loopback_hosts() {
        for blocked in [
            "localhost",
            "localhost.",
            "sub.localhost",
            "127.0.0.1",
            "10.0.0.1",
            "100.64.0.1",
            "169.254.169.254",
            "172.16.0.1",
            "192.168.1.1",
            "::1",
            "[::1]",
            "[::ffff:127.0.0.1]",
            "[::ffff:8.8.8.8]",
            "[fc00::1]",
            "[fe90::1]",
            "[fe80::1%25eth0]",
            "[64:ff9b::1]",
            "[64:ff9b::7f00:1]",
        ] {
            assert!(is_private_host(blocked), "{blocked}");
        }
        for allowed in ["example.com", "93.184.216.34", "1.1.1.1"] {
            assert!(!is_private_host(allowed), "{allowed}");
        }
    }

    #[test]
    fn validates_range_malformed_after_eof_and_whitespace() {
        assert_eq!(parse_range("bytes= 2-5 ", 10), RangeOutcome::Satisfiable(2, 5));
        assert_eq!(parse_range("bytes=999-abc", 10), RangeOutcome::Ignore);
        assert_eq!(parse_range("bytes=999-100", 10), RangeOutcome::Ignore);
    }

    #[test]
    fn rewrites_hls_playlists_through_native_proxy() {
        let base = url::Url::parse("https://api.example/dir/master.m3u8").unwrap();
        let playlist = "#EXTM3U\n#EXT-X-MAP:URI=\"init.mp4\"\nseg1.ts\nhttps://cdn2.api.example/seg2.ts\nhttps://other.test/seg3.ts\n";
        let out = rewrite_hls_playlist_native(playlist, &base, 4200, "tok", Some("{\"Referer\":\"https://s/\"}"));
        assert!(out.contains("http://127.0.0.1:4200/t/tok/stream?url=https%3A%2F%2Fapi.example%2Fdir%2Finit.mp4"));
        assert!(out.contains("http://127.0.0.1:4200/t/tok/stream?url=https%3A%2F%2Fapi.example%2Fdir%2Fseg1.ts"));
        assert!(out.contains("http://127.0.0.1:4200/t/tok/stream?url=https%3A%2F%2Fcdn2.api.example%2Fseg2.ts"));
        assert!(out.contains("\nhttps://other.test/seg3.ts"));
        assert!(!out.contains("other.test%2Fseg3.ts"));
    }

    #[test]
    fn restricts_main_webview_navigation_to_app_origins() {
        assert!(is_allowed_main_navigation(&url::Url::parse("tauri://localhost/").unwrap()));
        assert!(is_allowed_main_navigation(&url::Url::parse("http://tauri.localhost/").unwrap()));
        assert!(is_allowed_main_navigation(&url::Url::parse("about:blank").unwrap()));
        assert!(!is_allowed_main_navigation(&url::Url::parse("https://evil.example/").unwrap()));
        assert!(!is_allowed_main_navigation(&url::Url::parse("file:///etc/passwd").unwrap()));
    }
}

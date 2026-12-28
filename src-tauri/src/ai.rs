//! Native HTTP transport for AI requests (AI-01).
//!
//! The webview's `fetch` runs from origin `https://tauri.localhost`, so every
//! call to an AI endpoint is cross-origin and most OpenAI-compatible servers
//! fail the CORS preflight the browser requires (curl has no CORS, hence
//! "works in curl but not in the app"); plain-http LAN endpoints are
//! additionally blocked by the CSP. Routing the request through reqwest here
//! gives curl parity: anything curl can reach, the AI panel can reach.
//!
//! Responses are streamed back to the frontend over a `Channel` as whole
//! lines, so the existing SSE parsing there keeps working unchanged.

use std::collections::{hash_map::Entry, HashMap, VecDeque};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use futures_util::StreamExt;
use tauri::ipc::Channel;

#[derive(Clone, serde::Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum AiEvent {
    Status { status: u16 },
    Chunk { data: String },
    Done,
}

/// AI-29: the request body can be large enough that the separate cancel IPC
/// arrives first. Remember a bounded number of unmatched cancellations. A
/// matching registration consumes one before any network work can begin.
const EARLY_CANCEL_LIMIT: usize = 256;

#[derive(Default)]
struct Requests {
    active: HashMap<u32, Option<tokio::sync::oneshot::Sender<()>>>,
    early: VecDeque<u32>,
}

impl Requests {
    fn register(&mut self, id: u32) -> Result<tokio::sync::oneshot::Receiver<()>, String> {
        if let Some(index) = self.early.iter().position(|&pending| pending == id) {
            self.early.remove(index);
            return Err("cancelled".to_owned());
        }
        let Entry::Vacant(slot) = self.active.entry(id) else {
            return Err("AI request is already in progress".to_owned());
        };
        let (send, receive) = tokio::sync::oneshot::channel();
        slot.insert(Some(send));
        Ok(receive)
    }

    fn cancel(&mut self, id: u32) {
        if let Some(slot) = self.active.get_mut(&id) {
            // Keep the slot reserved until the task observes cancellation.
            if let Some(send) = slot.take() {
                let _ = send.send(());
            }
        } else if !self.early.contains(&id) {
            // A late cancellation of a completed request is indistinguishable
            // from an early one. Do not retain arbitrary IDs indefinitely.
            if self.early.len() >= EARLY_CANCEL_LIMIT {
                self.early.pop_front();
            }
            self.early.push_back(id);
        }
    }
}

#[derive(Default)]
pub struct AiCancel(Mutex<Requests>);

/// Hard cap on streamed response size per request so an abusive/buggy endpoint
/// cannot exhaust process memory.
const MAX_AI_RESPONSE_BYTES: usize = 16 * 1024 * 1024;

/// One shared client so connection pools / TLS sessions are reused across
/// requests instead of being rebuilt per call. Redirects are disabled so a
/// configured API key can never be forwarded to a redirect target.
fn client() -> Result<&'static reqwest::Client, String> {
    static CLIENT: OnceLock<Result<reqwest::Client, &'static str>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .build()
                // A default client would silently follow redirects.
                .map_err(|_| "Could not reach the AI endpoint: client initialization failed")
        })
        .as_ref()
        .map_err(|message| (*message).to_owned())
}

/// AI-30: replacing invalid bytes can turn a damaged response into a valid
/// but different rewrite. A newline cannot split a UTF-8 character, so only
/// the trailing partial line needs to wait for the next network chunk.
fn decode_chunk(bytes: Vec<u8>) -> Result<Option<String>, String> {
    String::from_utf8(bytes)
        .map(Some)
        .map_err(|_| "AI response stream failed: invalid UTF-8".to_owned())
}

fn take_complete_lines(buf: &mut Vec<u8>, previous_len: usize) -> Result<Option<String>, String> {
    // The previous remainder contains no newlines. Scanning it per chunk
    // makes a long single-line response quadratic in its length.
    let Some(end) = buf[previous_len..].iter().rposition(|&b| b == b'\n') else {
        return Ok(None);
    };
    decode_chunk(buf.drain(..previous_len + end + 1).collect())
}

/// Drain whatever is left after the stream ends (a body with no trailing
/// newline, e.g. a non-streamed JSON response).
fn flush_remainder(buf: &mut Vec<u8>) -> Result<Option<String>, String> {
    if buf.is_empty() {
        return Ok(None);
    }
    decode_chunk(std::mem::take(buf))
}

/// The request proper: send, report the status, stream the body line-wise.
/// Non-2xx statuses are NOT errors here — the body still streams so the
/// frontend can map the status + body snippet to its existing messages.
async fn run_request(
    endpoint: &str,
    api_key: Option<String>,
    body: String,
    connect_timeout_ms: u64,
    total_timeout_ms: Option<u64>,
    channel: &Channel<AiEvent>,
) -> Result<(), String> {
    let fut = async {
        let mut req = client()?
            .post(endpoint)
            .header("Content-Type", "application/json")
            .body(body);
        if let Some(key) = api_key.filter(|k| !k.is_empty()) {
            req = req.header("Authorization", format!("Bearer {key}"));
        }

        // The connect timeout guards until the response HEADERS arrive; a slow
        // generation after that is legitimate and must not be cut off.
        let resp = tokio::time::timeout(Duration::from_millis(connect_timeout_ms), req.send())
            .await
            .map_err(|_| "timed out".to_string())?
            .map_err(|_| "Could not reach the AI endpoint".to_owned())?;

        let send = |event| {
            channel
                .send(event)
                .map_err(|_| "AI response stream failed: channel closed".to_owned())
        };
        send(AiEvent::Status {
            status: resp.status().as_u16(),
        })?;

        let mut stream = resp.bytes_stream();
        let mut buf: Vec<u8> = Vec::new();
        let mut total_bytes: usize = 0;
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.map_err(|_| "AI response stream failed".to_owned())?;
            total_bytes = total_bytes.saturating_add(chunk.len());
            if total_bytes > MAX_AI_RESPONSE_BYTES {
                return Err("AI response exceeded maximum size limit".to_string());
            }
            let previous_len = buf.len();
            buf.extend_from_slice(&chunk);
            if let Some(lines) = take_complete_lines(&mut buf, previous_len)? {
                send(AiEvent::Chunk { data: lines })?;
            }
        }
        if let Some(rest) = flush_remainder(&mut buf)? {
            send(AiEvent::Chunk { data: rest })?;
        }
        send(AiEvent::Done)
    };

    match total_timeout_ms {
        Some(total) => tokio::time::timeout(Duration::from_millis(total), fut)
            .await
            .map_err(|_| "timed out".to_string())?,
        None => fut.await,
    }
}

/// True when this URL may carry an API key: either it is https, or its host is
/// loopback so nothing reaches a network. `IpAddr::is_loopback` covers all of
/// 127.0.0.0/8 and `::1`; `*.localhost` is reserved as loopback by RFC 6761.
fn endpoint_is_key_safe(url: &reqwest::Url) -> bool {
    if url.scheme() == "https" {
        return true;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    let host = host.trim_start_matches('[').trim_end_matches(']').to_ascii_lowercase();
    if host == "localhost" || host.ends_with(".localhost") {
        return true;
    }
    host.parse::<std::net::IpAddr>().is_ok_and(|ip| ip.is_loopback())
}

/// Ordinary endpoint preferences must not double as a credential store.
fn endpoint_is_valid(url: &reqwest::Url) -> bool {
    // AI-24: keep this allowlist in sync with aiEndpoint.ts. A denylist of
    // common credential names silently admitted x-api-key and similar tokens.
    static VERSION: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"^api-version=(?:v?[0-9]{1,4}(?:[.-][0-9]{1,4}){0,3}(?:-?(?:alpha|beta|preview)(?:\.?[0-9]{1,3})?)?|preview|latest)$")
            .expect("valid API version pattern")
    });
    matches!(url.scheme(), "http" | "https")
        && url.username().is_empty()
        && url.password().is_none()
        && url.fragment().is_none()
        && url.query().is_none_or(|query| query.is_empty() || VERSION.is_match(query))
}

// The parameter list mirrors the IPC contract with aiTransport.ts one-to-one;
// bundling them into a struct would only move the same eight fields around.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn ai_request(
    state: tauri::State<'_, AiCancel>,
    id: u32,
    endpoint: String,
    api_key: Option<String>,
    body: String,
    connect_timeout_ms: u64,
    total_timeout_ms: Option<u64>,
    channel: Channel<AiEvent>,
) -> Result<(), String> {
    // The frontend validates too, but the endpoint is user-configured input
    // crossing a trust boundary — re-check here (defense in depth).
    let parsed = reqwest::Url::parse(&endpoint).ok();
    let valid = parsed.as_ref().is_some_and(endpoint_is_valid);
    if !valid {
        return Err("AI endpoint must be a valid http:// or https:// URL.".to_string());
    }

    // A credential must never cross a network unencrypted. Keyless plain-http
    // stays allowed so a local model server on the LAN keeps working (AI-01
    // exists precisely to support those); it is the key that needs TLS.
    // This is the real enforcement point — the frontend check is only UX.
    // SECURITY, issue #91 item 3.
    let has_key = api_key.as_deref().is_some_and(|k| !k.is_empty());
    if has_key && parsed.as_ref().is_some_and(|u| !endpoint_is_key_safe(u)) {
        return Err(
            "Refusing to send your API key unencrypted to a remote host. Use an https:// \
             endpoint, or clear the API key if this server does not need one."
                .to_string(),
        );
    }

    let cancel_rx = state
        .0
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .register(id)?;

    // "cancelled" is a contract with the frontend transport: it maps exactly
    // that string to an AbortError so a user cancel isn't shown as a failure.
    let result = tokio::select! {
        biased;
        _ = cancel_rx => Err("cancelled".to_string()),
        r = run_request(&endpoint, api_key, body, connect_timeout_ms, total_timeout_ms, &channel) => r,
    };

    // Single removal point: the select above is the only way out of the
    // request, so this covers success, error, timeout, and cancellation.
    state
        .0
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .active
        .remove(&id);
    result
}

#[tauri::command]
pub async fn ai_cancel(state: tauri::State<'_, AiCancel>, id: u32) -> Result<(), String> {
    state
        .0
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .cancel(id);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        endpoint_is_key_safe, endpoint_is_valid, flush_remainder, take_complete_lines,
        Requests, EARLY_CANCEL_LIMIT,
    };

    #[test]
    fn early_cancel_is_consumed_before_a_request_can_start() {
        let mut requests = Requests::default();
        requests.cancel(7);
        requests.cancel(7);
        assert_eq!(requests.register(7).err().as_deref(), Some("cancelled"));
        assert!(requests.active.is_empty());
        assert!(requests.early.is_empty());
        assert!(requests.register(8).is_ok());
    }

    #[test]
    fn repeated_cancel_does_not_replace_or_revoke_another_request() {
        let mut requests = Requests::default();
        let mut first = requests.register(7).unwrap();
        let mut second = requests.register(8).unwrap();
        requests.cancel(7);
        requests.cancel(7);
        assert!(first.try_recv().is_ok());
        assert!(second.try_recv().is_err());
        // A dropped sender also returns an error. Request 8 must still be cancellable.
        requests.cancel(8);
        assert!(second.try_recv().is_ok());
        assert!(requests.register(7).is_err());
        assert!(requests.early.is_empty());
        requests.active.remove(&7);
        assert!(requests.register(7).is_ok());
    }

    #[test]
    fn unmatched_cancellations_are_bounded() {
        let mut requests = Requests::default();
        for id in 0..=EARLY_CANCEL_LIMIT as u32 {
            requests.cancel(id);
        }
        assert_eq!(requests.early.len(), EARLY_CANCEL_LIMIT);
        assert!(requests.register(0).is_ok());
        assert_eq!(
            requests.register(EARLY_CANCEL_LIMIT as u32).err().as_deref(),
            Some("cancelled")
        );
    }

    #[test]
    fn rejects_credentials_in_plain_endpoint_settings() {
        let valid = |raw: &str| endpoint_is_valid(&reqwest::Url::parse(raw).unwrap());
        assert!(valid("https://example.test/v1?api-version=2025-01-01"));
        assert!(valid("https://example.test/v1?api-version=2025-01-01-preview"));
        assert!(valid("https://example.test/v1?api-version=v1beta"));
        assert!(!valid("https://user:secret@example.test/v1"));
        assert!(!valid("https://example.test/v1?API_KEY=secret"));
        assert!(!valid("https://example.test/v1?access-token=secret"));
        assert!(!valid("https://example.test/v1?x-api-key=secret"));
        assert!(!valid("https://example.test/v1?api-version=1&x-api-key=secret"));
        assert!(!valid("https://example.test/v1?api-version=1&api-version=2"));
        assert!(!valid("https://example.test/v1?api-version=secret"));
        assert!(!valid("https://example.test/v1#secret"));
    }

    fn key_safe(url: &str) -> bool {
        endpoint_is_key_safe(&reqwest::Url::parse(url).expect("test url must parse"))
    }

    #[test]
    fn https_may_always_carry_a_key() {
        assert!(key_safe("https://api.openai.com/v1/chat/completions"));
        assert!(key_safe("https://192.168.1.50/v1/chat/completions"));
    }

    #[test]
    fn plain_http_to_loopback_may_carry_a_key() {
        assert!(key_safe("http://localhost:1234/v1/chat/completions"));
        assert!(key_safe("http://127.0.0.1:11434/v1/chat/completions"));
        // All of 127.0.0.0/8 is loopback, not just .0.1.
        assert!(key_safe("http://127.1.2.3:11434/v1"));
        assert!(key_safe("http://[::1]:11434/v1"));
        // RFC 6761 reserves *.localhost as loopback.
        assert!(key_safe("http://ollama.localhost:11434/v1"));
    }

    #[test]
    fn plain_http_off_box_must_not_carry_a_key() {
        assert!(!key_safe("http://192.168.1.50:11434/v1/chat/completions"));
        assert!(!key_safe("http://api.openai.com/v1/chat/completions"));
        assert!(!key_safe("http://10.0.0.7/v1"));
        // Not loopback despite looking local-ish.
        assert!(!key_safe("http://0.0.0.0:11434/v1"));
        assert!(!key_safe("http://localhost.evil.com/v1"));
    }

    #[test]
    fn no_newline_returns_none_and_keeps_buffer() {
        let mut buf = b"partial line".to_vec();
        assert_eq!(take_complete_lines(&mut buf, 0).unwrap(), None);
        assert_eq!(buf, b"partial line");
    }

    #[test]
    fn splits_complete_lines_from_trailing_partial() {
        let mut buf = b"data: one\ndata: two\ndata: thr".to_vec();
        assert_eq!(
            take_complete_lines(&mut buf, 0).unwrap(),
            Some("data: one\ndata: two\n".to_string())
        );
        assert_eq!(buf, b"data: thr");
    }

    #[test]
    fn multibyte_char_split_across_chunks_survives() {
        // "é" is 0xC3 0xA9; a network chunk boundary can fall between the two
        // bytes. The partial byte must stay buffered (no lossy replacement)
        // until its line completes.
        let mut buf = b"line one\n\xC3".to_vec();
        assert_eq!(take_complete_lines(&mut buf, 0).unwrap(), Some("line one\n".to_string()));
        assert_eq!(buf, b"\xC3");

        buf.extend_from_slice(b"\xA9 end\n");
        assert_eq!(take_complete_lines(&mut buf, 1).unwrap(), Some("é end\n".to_string()));
        assert!(buf.is_empty());
    }

    #[test]
    fn malformed_utf8_never_becomes_a_rewrite() {
        let mut line = b"data: {\"content\":\"\xff\"}\n".to_vec();
        assert!(take_complete_lines(&mut line, 0).is_err());
        let mut tail = b"{\"content\":\"\xc3".to_vec();
        assert_eq!(take_complete_lines(&mut tail, 0).unwrap(), None);
        assert!(flush_remainder(&mut tail).is_err());
        let mut valid = b"\xf0\x9f".to_vec();
        assert_eq!(take_complete_lines(&mut valid, 0).unwrap(), None);
        valid.extend_from_slice(b"\x8c\x8d");
        assert_eq!(flush_remainder(&mut valid).unwrap().as_deref(), Some("🌍"));
    }

    #[test]
    fn flush_returns_remainder_once() {
        let mut buf = b"{\"no\":\"newline\"}".to_vec();
        assert_eq!(
            flush_remainder(&mut buf).unwrap(),
            Some("{\"no\":\"newline\"}".to_string())
        );
        assert!(buf.is_empty());
        assert_eq!(flush_remainder(&mut buf).unwrap(), None);
    }
}

//! HTTP/SSE/cookie/gzip helpers shared by the harness and the mock upstream.

use std::sync::OnceLock;
use std::time::Duration;

use axum::http::HeaderMap;
use serde_json::Value;

use crate::config;

pub type BoxError = Box<dyn std::error::Error + Send + Sync>;
pub type Res<T = ()> = Result<T, BoxError>;

/// Fails with a message unless the condition holds.
pub fn require(cond: bool, msg: impl Into<String>) -> Res<()> {
    if cond {
        Ok(())
    } else {
        Err(msg.into().into())
    }
}

/// The shared reqwest client. Redirects are never followed, mirroring the TS
/// `redirect: 'manual'` probes in the harness.
pub fn client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .expect("build e2e http client")
    })
}

#[derive(Debug, Clone)]
pub struct HttpResponse {
    pub status: u16,
    pub headers: HeaderMap,
    pub body: Vec<u8>,
}

impl HttpResponse {
    pub fn ok(&self) -> bool {
        (200..300).contains(&self.status)
    }
    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }
    pub fn json(&self) -> Res<Value> {
        serde_json::from_slice(&self.body).map_err(|e| {
            let snippet: String = self.text().chars().take(300).collect();
            format!("invalid JSON ({e}): {snippet}").into()
        })
    }
    pub fn header(&self, name: &str) -> Option<String> {
        self.headers
            .get(name)
            .map(|value| value.to_str().unwrap_or_default().to_string())
    }
}

/// Sends one HTTP request with the per-request deadline (E2E_REQUEST_TIMEOUT_MS).
/// The deadline covers connect + response body read, so a wedged server cannot stall
/// the suite without naming the method and URL.
pub async fn send(
    method: &str,
    url: &str,
    headers: &[(&str, &str)],
    body: Option<Vec<u8>>,
    timeout_ms: Option<u64>,
) -> Res<HttpResponse> {
    let timeout = Duration::from_millis(timeout_ms.unwrap_or_else(config::request_timeout_ms));
    let method_owned = reqwest::Method::from_bytes(method.as_bytes())
        .map_err(|e| format!("bad HTTP method {method}: {e}"))?;
    let mut req = client().request(method_owned, url);
    for (name, value) in headers {
        req = req.header(*name, *value);
    }
    if let Some(body) = body {
        req = req.body(body);
    }
    let fut = async {
        let resp = req
            .send()
            .await
            .map_err(|e| format!("{method} {url} — request failed ({e})"))?;
        let status = resp.status().as_u16();
        let headers = resp.headers().clone();
        let bytes = resp
            .bytes()
            .await
            .map_err(|e| format!("{method} {url} — body read failed ({e})"))?;
        Ok::<HttpResponse, BoxError>(HttpResponse {
            status,
            headers,
            body: bytes.to_vec(),
        })
    };
    match tokio::time::timeout(timeout, fut).await {
        Ok(result) => result,
        Err(_) => Err(format!(
            "{method} {url} — no response within {}ms",
            timeout.as_millis()
        )
        .into()),
    }
}

pub async fn get(url: &str, headers: &[(&str, &str)]) -> Res<HttpResponse> {
    send("GET", url, headers, None, None).await
}

pub async fn post_json(url: &str, body: &Value, headers: &[(&str, &str)]) -> Res<HttpResponse> {
    let mut all: Vec<(&str, &str)> = vec![("content-type", "application/json")];
    all.extend_from_slice(headers);
    let bytes = serde_json::to_vec(body)?;
    send("POST", url, &all, Some(bytes), None).await
}

/// Splits an SSE body into parsed JSON `data:` payloads (LF boundaries; [DONE] skipped).
pub fn sse_events(text: &str) -> Vec<Value> {
    let mut events = Vec::new();
    for block in text.split("\n\n") {
        let data_lines: Vec<&str> = block
            .lines()
            .filter(|line| line.starts_with("data:"))
            .map(|line| line[5..].trim())
            .collect();
        if data_lines.is_empty() {
            continue;
        }
        let payload = data_lines.join("\n");
        if payload == "[DONE]" {
            continue;
        }
        if let Ok(value) = serde_json::from_str::<Value>(&payload) {
            events.push(value);
        }
    }
    events
}

/// First `name=value` pair from a Set-Cookie header.
pub fn extract_cookie(set_cookie: Option<&str>) -> Res<String> {
    let set_cookie = set_cookie.ok_or("missing set-cookie header")?;
    Ok(set_cookie.split(';').next().unwrap_or_default().to_string())
}

/// Reads one Set-Cookie attribute. Some("") for a valueless flag (HttpOnly), None when absent.
pub fn cookie_attribute(set_cookie: Option<&str>, name: &str) -> Res<Option<String>> {
    let set_cookie = set_cookie.ok_or("missing set-cookie header")?;
    for part in set_cookie.split(';').skip(1) {
        let mut pieces = part.trim().splitn(2, '=');
        let key = pieces.next().unwrap_or_default();
        if key.eq_ignore_ascii_case(name) {
            return Ok(Some(pieces.next().unwrap_or_default().to_string()));
        }
    }
    Ok(None)
}

/// IEEE CRC-32 used by the gzip trailer.
pub fn crc32(data: &[u8]) -> u32 {
    let mut crc: u32 = 0xFFFF_FFFF;
    for byte in data {
        crc ^= *byte as u32;
        for _ in 0..8 {
            if crc & 1 != 0 {
                crc = (crc >> 1) ^ 0xEDB8_8320;
            } else {
                crc >>= 1;
            }
        }
    }
    !crc
}

/// Valid gzip member using only stored (uncompressed) deflate blocks. The recorder only
/// needs a body the gateway's decompressor accepts, so this avoids a compression crate.
pub fn gzip_stored(data: &[u8]) -> Vec<u8> {
    let mut out = vec![0x1f, 0x8b, 0x08, 0x00, 0, 0, 0, 0, 0, 0xff];
    let mut offset = 0usize;
    loop {
        let end = (offset + 65_535).min(data.len());
        let chunk = &data[offset..end];
        let last = end >= data.len();
        out.push(if last { 0x01 } else { 0x00 });
        let len = chunk.len() as u16;
        out.extend_from_slice(&len.to_le_bytes());
        out.extend_from_slice(&(!len).to_le_bytes());
        out.extend_from_slice(chunk);
        offset = end;
        if last {
            break;
        }
    }
    out.extend_from_slice(&crc32(data).to_le_bytes());
    out.extend_from_slice(&(data.len() as u32).to_le_bytes());
    out
}

/// Minimal inflate for the stored-block gzip members this crate produces (test helper).
pub fn gunzip_stored(gz: &[u8]) -> Result<Vec<u8>, String> {
    if gz.len() < 18 || gz[..3] != [0x1f, 0x8b, 0x08] {
        return Err("not a gzip member".to_string());
    }
    let mut pos = 10usize;
    let mut out = Vec::new();
    loop {
        if pos + 5 > gz.len() {
            return Err("truncated deflate block".to_string());
        }
        let header = gz[pos];
        pos += 1;
        let len = u16::from_le_bytes([gz[pos], gz[pos + 1]]) as usize;
        let nlen = u16::from_le_bytes([gz[pos + 2], gz[pos + 3]]);
        if !nlen != len as u16 {
            return Err("bad stored block length".to_string());
        }
        pos += 4;
        if pos + len > gz.len() {
            return Err("truncated stored block".to_string());
        }
        out.extend_from_slice(&gz[pos..pos + len]);
        pos += len;
        if header & 0x01 != 0 {
            break;
        }
    }
    if pos + 8 != gz.len() {
        return Err("bad gzip trailer length".to_string());
    }
    let crc = u32::from_le_bytes([gz[pos], gz[pos + 1], gz[pos + 2], gz[pos + 3]]);
    let isize_ = u32::from_le_bytes([gz[pos + 4], gz[pos + 5], gz[pos + 6], gz[pos + 7]]);
    if crc != crc32(&out) {
        return Err("crc mismatch".to_string());
    }
    if isize_ as usize != out.len() {
        return Err("isize mismatch".to_string());
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gzip_round_trips_empty_small_and_large() {
        for sample in [vec![], b"hello world".to_vec(), vec![b'x'; 200_000]] {
            assert_eq!(gunzip_stored(&gzip_stored(&sample)).unwrap(), sample);
        }
        assert!(gunzip_stored(&[0u8; 4]).is_err());
    }

    #[test]
    fn sse_events_parses_multi_line_and_skips_done_and_non_json() {
        let text = concat!(
            "data: {\"a\":1}\n\n",
            "event: response.created\ndata: {\"type\":\"response.created\"}\n\n",
            "data: [DONE]\n\n",
            "data: not-json\n\n",
            "data: {\"multi\":\ndata: 2}\n\n"
        );
        let events = sse_events(text);
        assert_eq!(events.len(), 3);
        assert_eq!(events[0]["a"], 1);
        assert_eq!(events[1]["type"], "response.created");
        assert_eq!(events[2]["multi"], 2);
    }

    #[test]
    fn cookie_helpers_parse_flags_and_values() {
        let sc = "okr_session=abc.123.sig; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000";
        assert_eq!(extract_cookie(Some(sc)).unwrap(), "okr_session=abc.123.sig");
        assert_eq!(
            cookie_attribute(Some(sc), "HttpOnly").unwrap(),
            Some(String::new())
        );
        assert_eq!(
            cookie_attribute(Some(sc), "samesite").unwrap(),
            Some("Lax".into())
        );
        assert_eq!(
            cookie_attribute(Some(sc), "Path").unwrap(),
            Some("/".into())
        );
        assert_eq!(
            cookie_attribute(Some(sc), "Max-Age").unwrap(),
            Some("2592000".into())
        );
        assert_eq!(cookie_attribute(Some(sc), "Secure").unwrap(), None);
        assert_eq!(
            cookie_attribute(Some("a=b; Secure"), "Secure").unwrap(),
            Some(String::new())
        );
        assert!(extract_cookie(None).is_err());
    }
}

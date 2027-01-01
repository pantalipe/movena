//! One authenticated question at a time. Only the Movies page knows the catalogue.
use ring::{
    hmac,
    rand::{SecureRandom, SystemRandom},
};
use serde::{Deserialize, Serialize};
use std::{sync::Mutex, time::Duration};
use tauri::{AppHandle, Emitter, EventTarget, Manager, WebviewWindow};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::oneshot,
    time::timeout,
};

const ADDRESS: &str = "127.0.0.1:47683";
const MAX_REQUEST: u64 = 512;
const MAX_RESPONSE: usize = 4096;
const TAG_SIZE: usize = 32;

fn hex(value: &str, size: usize) -> bool {
    value.len() == size
        && value
            .bytes()
            .all(|c| c.is_ascii_digit() || matches!(c, b'a'..=b'f'))
}

fn configured_key(enabled: &str, secret: &str) -> Option<hmac::Key> {
    (enabled == "1" && hex(secret, 64))
        .then(|| hmac::Key::new(hmac::HMAC_SHA256, secret.as_bytes()))
}

pub(crate) fn session_key() -> Option<hmac::Key> {
    if !cfg!(windows) {
        return None;
    }
    let secret = std::env::var("MOVENA_PANDA_SESSION").ok()?;
    // Before creating WebView2 or any children. Windows permits process environment removal.
    #[cfg(windows)]
    std::env::remove_var("MOVENA_PANDA_SESSION");
    configured_key(&std::env::var("MOVENA_PANDA_ENABLED").ok()?, &secret)
}

fn valid_text(text: &str, min: usize, max: usize) -> bool {
    text.trim() == text
        && (min..=max).contains(&text.chars().count())
        && text.chars().any(char::is_alphanumeric)
        && text
            .chars()
            .all(|c| c.is_alphanumeric() || " -'’.,:!?()[]+&…".contains(c))
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(tag = "op", rename_all = "lowercase", deny_unknown_fields)]
enum Request {
    Search { query: String },
    Select { id: String },
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Message {
    request_id: String,
    request: Request,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Choice {
    id: String,
    title: String,
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "status", rename_all = "lowercase", deny_unknown_fields)]
pub(crate) enum Reply {
    Results { items: Vec<Choice> },
    Pending {},
    Unavailable {},
}

impl Request {
    fn accepts(&self, reply: &Reply) -> bool {
        match (self, reply) {
            (_, Reply::Unavailable {}) | (Self::Select { .. }, Reply::Pending {}) => true,
            (Self::Search { .. }, Reply::Results { items }) => {
                items.len() <= 5
                    && items
                        .iter()
                        .all(|item| hex(&item.id, 32) && valid_text(&item.title, 1, 96))
            }
            _ => false,
        }
    }
}

fn trusted_page(label: &str, url: &url::Url) -> bool {
    label == "main"
        && url.origin().ascii_serialization() == "http://tauri.localhost"
        && url.username().is_empty()
        && url.password().is_none()
        && url.path() == "/movies"
}

fn trusted(window: &WebviewWindow) -> bool {
    window
        .url()
        .is_ok_and(|url| trusted_page(window.label(), &url))
}

#[derive(Default)]
pub(crate) struct Pending {
    slot: Mutex<Option<(String, oneshot::Sender<Reply>)>>,
}

impl Pending {
    fn complete(&self, id: &str, reply: Reply) -> bool {
        let Ok(mut slot) = self.slot.lock() else {
            return false;
        };
        slot.take_if(|(expected, _)| expected.as_str() == id)
            .is_some_and(|(_, sender)| sender.send(reply).is_ok())
    }
}

#[tauri::command(async)]
pub(crate) fn panda_movie_reply(
    window: WebviewWindow,
    request_id: String,
    reply: Reply,
) -> bool {
    trusted(&window) && window.state::<Pending>().complete(&request_id, reply)
}

async fn ask_page(app: &AppHandle, message: Message) -> Option<Reply> {
    let window = app.get_webview_window("main").filter(trusted)?;
    let (send, receive) = oneshot::channel();
    *app.state::<Pending>().slot.lock().ok()? = Some((message.request_id.clone(), send));
    window
        .emit_to(EventTarget::webview_window("main"), "panda-movies", message)
        .ok()?;
    receive.await.ok()
}

// PMV1 + client nonce + server nonce. Domain-separated proofs bind both directions
// to this connection. Even a different process occupying the port gets no query.
fn signed_part(kind: u8, handshake: &[u8; 36], body: &[u8]) -> Vec<u8> {
    [&[kind][..], handshake, body].concat()
}

fn authenticate(key: &hmac::Key, handshake: &[u8; 36], frame: &[u8]) -> Option<Request> {
    if frame.len() > TAG_SIZE + MAX_REQUEST as usize {
        return None;
    }
    let (tag, body) = frame.split_at_checked(TAG_SIZE)?;
    hmac::verify(key, &signed_part(b'Q', handshake, body), tag).ok()?;
    let request = serde_json::from_slice(body).ok()?;
    match &request {
        Request::Search { query } if valid_text(query, 2, 80) => Some(request),
        Request::Select { id } if hex(id, 32) => Some(request),
        _ => None,
    }
}

async fn serve(app: &AppHandle, key: &hmac::Key, mut stream: TcpStream) -> Option<()> {
    let mut handshake = [0; 36];
    stream.read_exact(&mut handshake[..20]).await.ok()?;
    if &handshake[..4] != b"PMV1" {
        return None;
    }
    let mut nonce = [0; 16];
    SystemRandom::new().fill(&mut nonce).ok()?;
    handshake[20..].copy_from_slice(&nonce);
    let proof = hmac::sign(key, &signed_part(b'S', &handshake, &[]));
    stream.write_all(&nonce).await.ok()?;
    stream.write_all(proof.as_ref()).await.ok()?;

    // EOF delimits exactly one request. Read one extra byte to detect overflow.
    let mut frame = Vec::new();
    (&mut stream)
        .take(TAG_SIZE as u64 + MAX_REQUEST + 1)
        .read_to_end(&mut frame)
        .await
        .ok()?;
    let request = authenticate(key, &handshake, &frame)?;
    let message = Message {
        request_id: format!("{:032x}", u128::from_be_bytes(nonce)),
        request: request.clone(),
    };
    let reply = ask_page(app, message).await.unwrap_or(Reply::Unavailable {});
    if !request.accepts(&reply) {
        return None;
    }
    let body = serde_json::to_vec(&reply).ok()?;
    if body.len() > MAX_RESPONSE {
        return None;
    }
    let tag = hmac::sign(key, &signed_part(b'R', &handshake, &body));
    stream.write_all(tag.as_ref()).await.ok()?;
    stream.write_all(&body).await.ok()
}

pub(crate) fn start(app: AppHandle, key: hmac::Key) {
    tauri::async_runtime::spawn(async move {
        let Ok(listener) = TcpListener::bind(ADDRESS).await else {
            return;
        };
        while let Ok((stream, peer)) = listener.accept().await {
            if peer.ip().is_loopback() {
                let _ = timeout(Duration::from_secs(3), serve(&app, &key, stream)).await;
                if let Ok(mut slot) = app.state::<Pending>().slot.lock() {
                    *slot = None;
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_key() -> hmac::Key {
        configured_key("1", &"0123456789abcdef".repeat(4)).unwrap()
    }

    fn handshake() -> [u8; 36] {
        let mut bytes = [0; 36];
        bytes[..4].copy_from_slice(b"PMV1");
        for (i, byte) in bytes[4..].iter_mut().enumerate() {
            *byte = i as u8;
        }
        bytes
    }

    fn frame(body: &str) -> Vec<u8> {
        let tag = hmac::sign(&test_key(), &signed_part(b'Q', &handshake(), body.as_bytes()));
        [tag.as_ref(), body.as_bytes()].concat()
    }

    #[test]
    fn opt_in_and_packaged_window_only() {
        assert!(configured_key("", &"a".repeat(64)).is_none());
        assert!(configured_key("true", &"a".repeat(64)).is_none());
        assert!(configured_key("1", "").is_none());
        assert!(configured_key("1", &"x".repeat(64)).is_none());
        let page = url::Url::parse("http://tauri.localhost/movies").unwrap();
        assert!(trusted_page("main", &page));
        assert!(!trusted_page("other", &page));
        for url in [
            "http://localhost:5173/movies",
            "http://tauri.localhost.invalid/movies",
            "http://tauri.localhost:8888/movies",
            "http://tauri.localhost/series",
        ] {
            assert!(!trusted_page("main", &url::Url::parse(url).unwrap()));
        }
    }

    #[test]
    fn matches_python_hmac_vectors_and_rejects_replay() {
        let body = r#"{"op":"search","query":"Órbita"}"#;
        let key = test_key();
        let mut exchange = handshake();
        // Python hmac.digest with the synthetic client/server nonces 0..15 and 16..31.
        for (kind, text, expected) in [
            (b'S', "", "331274a49c83e81bf9e4af356d8dae83654a2f02b8987cc1c68219d2569c7de8"),
            (b'Q', body, "8284338ebb1bcd6862cf9a6dcef06fe8cff6bfd8fbdaf5eb174d6d2368f98bb1"),
            (b'R', r#"{"status":"results","items":[]}"#, "4c04ac745348bba6e2374ca04234c08e1ceaa7f8ee1c9b6605d17be0ff7b4b0e"),
        ] {
            let tag: [u8; TAG_SIZE] = std::array::from_fn(|i| {
                u8::from_str_radix(&expected[i * 2..i * 2 + 2], 16).unwrap()
            });
            hmac::verify(&key, &signed_part(kind, &exchange, text.as_bytes()), &tag).unwrap();
        }
        let mut packet = frame(body);
        assert!(matches!(
            authenticate(&key, &exchange, &packet),
            Some(Request::Search { .. })
        ));
        packet[0] ^= 1;
        assert!(authenticate(&key, &exchange, &packet).is_none());
        exchange[35] ^= 1;
        assert!(authenticate(&key, &exchange, &frame(body)).is_none());
    }

    #[test]
    fn strict_schema_even_for_an_authenticated_peer() {
        let parse = |body: &str| authenticate(&test_key(), &handshake(), &frame(body));
        for body in [
            "",
            r#"{"op":"play","id":"1"}"#,
            r#"{"op":"search","query":""}"#,
            r#"{"op":"search","query":"ab","origin":"evil"}"#,
            r#"{"op":"search","query":"ab","query":"cd"}"#,
            r#"{"op":"search","query":"https://example.test"}"#,
            r#"{"op":"select","id":"internal"}"#,
            r#"{"op":"select","id":"0123456789abcdef0123456789abcdef","path":"x"}"#,
        ] {
            assert!(parse(body).is_none());
        }
        assert!(parse(&format!(r#"{{"op":"search","query":"{}"}}"#, "a".repeat(81))).is_none());
        assert!(parse(&format!(r#"{{"op":"search","query":"ab"}}{}"#, " ".repeat(512))).is_none());
        let select = parse(r#"{"op":"select","id":"0123456789abcdef0123456789abcdef"}"#).unwrap();
        assert!(select.accepts(&Reply::Pending {}));
        assert!(!select.accepts(&Reply::Results { items: vec![] }));
        let search = parse(r#"{"op":"search","query":"ab"}"#).unwrap();
        assert!(!search.accepts(&Reply::Pending {}));
        assert!(search.accepts(&Reply::Results { items: vec![] }));
        let choice = || Choice {
            id: "a".repeat(32),
            title: "Azul".into(),
        };
        assert!(!search.accepts(&Reply::Results {
            items: (0..6).map(|_| choice()).collect(),
        }));
        assert!(serde_json::from_str::<Reply>(r#"{"status":"pending","url":"x"}"#).is_err());
    }

    #[test]
    fn only_one_matching_response_while_receiver_is_alive() {
        let pending = Pending::default();
        let (sender, mut receiver) = oneshot::channel();
        *pending.slot.lock().unwrap() = Some(("current".into(), sender));
        assert!(!pending.complete("stale", Reply::Pending {}));
        assert!(pending.complete("current", Reply::Pending {}));
        assert!(!pending.complete("current", Reply::Pending {}));
        assert!(matches!(receiver.try_recv(), Ok(Reply::Pending {})));
        let (sender, receiver) = oneshot::channel();
        *pending.slot.lock().unwrap() = Some(("past".into(), sender));
        drop(receiver);
        assert!(!pending.complete("past", Reply::Pending {}));
    }
}

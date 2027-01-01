//! One authenticated question at a time. Only the Movies page knows the catalogue.
use ring::{
    hmac,
    rand::{SecureRandom, SystemRandom},
};
use serde::{Deserialize, Serialize};
use std::{sync::Mutex, time::{Duration, Instant}};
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
    Searchplay { query: String },
    Select { id: String },
    Play { id: String },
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    play: Option<bool>,
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "status", rename_all = "lowercase", deny_unknown_fields)]
pub(crate) enum Reply {
    Results { items: Vec<Choice> },
    Pending {},
    Accepted {},
    Unavailable {},
}

impl Request {
    fn accepts(&self, reply: &Reply) -> bool {
        match (self, reply) {
            (_, Reply::Unavailable {}) | (Self::Select { .. }, Reply::Pending {}) => true,
            (Self::Play { .. }, Reply::Accepted {}) => true,
            (Self::Search { .. } | Self::Searchplay { .. }, Reply::Results { items }) => {
                items.len() <= 5
                    && items
                        .iter()
                        .all(|item| hex(&item.id, 32) && valid_text(&item.title, 1, 96)
                            && (item.play.is_none() || matches!(self, Self::Searchplay { .. }) && item.play == Some(true)))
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
    play: Mutex<Option<PlayPermit>>,
    playback: bool,
    start: Mutex<Option<(String, Instant)>>,
}

pub(crate) fn consume_tv_start(app: &AppHandle, id: &str) -> bool {
    let pending = app.state::<Pending>();
    if !pending.playback { return false; }
    let Some(deadline) = pending.take_start(id) else { return false; };
    let Some(window) = app.get_webview_window("main").filter(trusted) else { return false; };
    #[cfg(windows)]
    return crate::platform::windows::verify_tv(&window).is_ok() && Instant::now() < deadline;
    #[cfg(not(windows))]
    { let _ = (window, deadline); false }
}

struct PlayPermit {
    id: String,
    deadline: Instant,
    claimed: bool,
    prepared: bool,
    accepted: bool,
}

impl Pending {
    fn take_start(&self, id: &str) -> Option<Instant> {
        let mut start = self.start.lock().ok()?;
        let (_, deadline) = start.take_if(|(expected, _)| expected.as_str() == id)?;
        (self.playback && Instant::now() < deadline).then_some(deadline)
    }
    pub(crate) fn configured() -> Self {
        Self { playback: cfg!(windows) && std::env::var("MOVENA_PANDA_PLAYBACK").as_deref() == Ok("1"), ..Self::default() }
    }

    fn live(&self, id: &str) -> bool {
        self.slot.lock().is_ok_and(|slot| slot.as_ref().is_some_and(|(expected, sender)| expected == id && !sender.is_closed()))
    }

    fn valid_play(&self, id: &str, prepared: bool) -> bool {
        self.playback && self.live(id) && self.play.lock().is_ok_and(|play| play.as_ref().is_some_and(|p|
            p.id == id && Instant::now() < p.deadline && (!prepared || p.prepared)))
    }

    fn claim_play(&self, id: &str) -> bool {
        if !self.playback || !self.live(id) { return false; }
        let Ok(mut permit) = self.play.lock() else { return false; };
        let Some(p) = permit.as_mut() else { return false; };
        if p.id != id || p.claimed || Instant::now() >= p.deadline { return false; }
        p.claimed = true;
        true
    }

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
    if matches!(reply, Reply::Accepted {}) {
        if !trusted(&window) || !window.state::<Pending>().valid_play(&request_id, true) {
            return false;
        }
        #[cfg(windows)]
        if crate::platform::windows::verify_tv(&window).is_err()
            || window.state::<crate::player::NativePlayerManager>().occupied() {
            return false;
        }
        // Publish acceptance under the permit lock before waking the transport.
        // Its timeout cleanup must never undo a successfully accepted placement.
        let pending = window.state::<Pending>();
        let Ok(mut permit) = pending.play.lock() else { return false; };
        let Some(p) = permit.as_mut() else { return false; };
        if p.id != request_id || !p.prepared || Instant::now() >= p.deadline || !pending.live(&request_id) { return false; }
        let Ok(mut start) = pending.start.lock() else { return false; };
        *start = Some((request_id.clone(), p.deadline));
        p.accepted = pending.complete(&request_id, reply);
        if !p.accepted { *start = None; }
        return p.accepted;
    }
    trusted(&window) && window.state::<Pending>().complete(&request_id, reply)
}

#[tauri::command(async)]
pub(crate) fn panda_movie_prepare_tv(window: WebviewWindow, request_id: String) -> bool {
    let pending = window.state::<Pending>();
    if !trusted(&window) || !pending.claim_play(&request_id) { return false; }
    #[cfg(windows)]
    {
        let app = window.app_handle().clone();
        let (send, receive) = std::sync::mpsc::channel();
        let handle = app.clone();
        if app.run_on_main_thread(move || {
            let pending = handle.state::<Pending>();
            // Hold the lease through native mutation so timeout cleanup cannot
            // clear it between authorization and recording the applied placement.
            let result = (|| {
                let mut permit = pending.play.lock().ok()?;
                let p = permit.as_mut().filter(|p| p.id == request_id)?;
                if !pending.playback || Instant::now() >= p.deadline || !pending.live(&request_id)
                    || handle.get_webview_window("main").filter(trusted).is_none()
                    || handle.state::<crate::player::NativePlayerManager>().occupied() { return None; }
                crate::platform::windows::prepare_tv_on_main_thread(&handle).ok()?;
                p.prepared = true;
                Some(Instant::now() < p.deadline && pending.live(&request_id))
            })().unwrap_or(false);
            let _ = send.send(result);
        }).is_err() { return false; }
        return receive.recv().unwrap_or(false);
    }
    #[cfg(not(windows))]
    false
}

async fn ask_page(app: &AppHandle, message: Message) -> Option<Reply> {
    let window = app.get_webview_window("main").filter(trusted)?;
    let (send, receive) = oneshot::channel();
    *app.state::<Pending>().slot.lock().ok()? = Some((message.request_id.clone(), send));
    *app.state::<Pending>().play.lock().ok()? = matches!(message.request, Request::Play { .. }).then(|| PlayPermit {
        id: message.request_id.clone(), deadline: Instant::now() + Duration::from_millis(2500), claimed: false, prepared: false, accepted: false,
    });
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
        Request::Search { query } | Request::Searchplay { query } if valid_text(query, 2, 80) => Some(request),
        Request::Select { id } | Request::Play { id } if hex(id, 32) => Some(request),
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
    let mut request = authenticate(key, &handshake, &frame)?;
    if !app.state::<Pending>().playback {
        request = match request {
            Request::Searchplay { query } => Request::Search { query },
            Request::Play { .. } => return None,
            other => other,
        };
    }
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
                let abandoned = app.state::<Pending>().play.lock().ok().and_then(|mut play| play.take())
                    .is_some_and(|p| p.prepared && !p.accepted);
                #[cfg(windows)]
                if abandoned { let _ = crate::platform::windows::set_fullscreen(&app, false); }
                #[cfg(not(windows))]
                let _ = abandoned;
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

    #[test]
    fn playback_lease_is_explicit_live_exact_fresh_and_one_use() {
        let mut pending = Pending::default();
        let (sender, receiver) = oneshot::channel();
        *pending.slot.lock().unwrap() = Some(("current".into(), sender));
        *pending.play.lock().unwrap() = Some(PlayPermit {
            id: "current".into(), deadline: Instant::now() + Duration::from_secs(1),
            claimed: false, prepared: false, accepted: false,
        });
        assert!(!pending.claim_play("current"));
        pending.playback = true;
        assert!(!pending.claim_play("stale"));
        assert!(!pending.valid_play("current", true));
        assert!(pending.claim_play("current"));
        assert!(!pending.claim_play("current"));
        pending.play.lock().unwrap().as_mut().unwrap().prepared = true;
        assert!(pending.valid_play("current", true));
        pending.play.lock().unwrap().as_mut().unwrap().deadline = Instant::now();
        assert!(!pending.valid_play("current", true));
        pending.play.lock().unwrap().as_mut().unwrap().deadline = Instant::now() + Duration::from_secs(1);
        drop(receiver);
        assert!(!pending.valid_play("current", true));
    }

    #[test]
    fn native_start_is_single_use_exact_and_expiring() {
        let pending = Pending { playback: true, ..Pending::default() };
        *pending.start.lock().unwrap() = Some(("fresh".into(), Instant::now() + Duration::from_secs(1)));
        assert!(pending.take_start("wrong").is_none());
        assert!(pending.take_start("fresh").is_some());
        assert!(pending.take_start("fresh").is_none());
        *pending.start.lock().unwrap() = Some(("old".into(), Instant::now()));
        assert!(pending.take_start("old").is_none());
        assert!(pending.start.lock().unwrap().is_none());
    }

    #[test]
    fn separate_play_contract_cannot_accept_details_or_client_transport() {
        let parse = |body: &str| authenticate(&test_key(), &handshake(), &frame(body));
        let play = parse(r#"{"op":"play","id":"0123456789abcdef0123456789abcdef"}"#).unwrap();
        assert!(play.accepts(&Reply::Accepted {}));
        assert!(!play.accepts(&Reply::Pending {}));
        assert!(parse(r#"{"op":"play","id":"0123456789abcdef0123456789abcdef","url":"fixture"}"#).is_none());
        let search = parse(r#"{"op":"search","query":"ab"}"#).unwrap();
        let searchplay = parse(r#"{"op":"searchplay","query":"ab"}"#).unwrap();
        let results = Reply::Results { items: vec![Choice { id: "a".repeat(32), title: "Azul".into(), play: Some(true) }] };
        assert!(!search.accepts(&results));
        assert!(searchplay.accepts(&results));
        assert!(!searchplay.accepts(&Reply::Accepted {}));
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
            play: None,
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

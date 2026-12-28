//! The websocket that lets the server ask about a local folder. It is opened
//! here because the sign-in cookies never reach the page. Lost connections are
//! retried after 10 seconds, doubling up to five minutes.

use std::{
    sync::{Mutex, MutexGuard, PoisonError},
    time::Duration,
};

use futures_util::{SinkExt, StreamExt};
use reqwest::{Client, StatusCode, Url};
use reqwest_websocket::{Message as Frame, Upgrade};
use serde::Serialize;
use tauri::{AppHandle, State, async_runtime::JoinHandle, ipc::Channel};
use tokio::{
    sync::mpsc,
    time::{Instant, interval, sleep, sleep_until, timeout},
};

use crate::{
    desktop_http::{DesktopHttp, validated_url},
    device_identity::device_id,
    device_protocol::{ServerMessage, parse_device_message, parse_server_message},
};

const DEVICE_PATH: &str = "/api/v1/device/connect";
const HEARTBEAT_MESSAGE: &str = r#"{"type":"heartbeat"}"#;
const CLOSE_REFUSED: u16 = 1008;
const CLOSE_IDLE: u16 = 4001;
const CLOSE_REPLACED: u16 = 4002;
const CLOSE_UNAUTHORIZED: u16 = 4401;
/// Answers waiting to be written. More than this means the socket is stuck.
const OUTGOING_CAPACITY: usize = 64;

#[derive(Clone, Copy)]
pub struct Timings {
    heartbeat: Duration,
    /// How long without any message before the connection counts as lost.
    silence: Duration,
    first_retry: Duration,
    max_retry: Duration,
}

impl Default for Timings {
    fn default() -> Self {
        Self {
            heartbeat: Duration::from_secs(20),
            silence: Duration::from_secs(60),
            first_retry: Duration::from_secs(10),
            max_retry: Duration::from_secs(300),
        }
    }
}

impl Timings {
    fn retry_delay(&self, failures: u32) -> Duration {
        self.first_retry
            .saturating_mul(2u32.saturating_pow(failures))
            .min(self.max_retry)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum StopReason {
    /// No review has needed the connection for a while.
    Idle,
    /// Another window or process of this app took over.
    Replaced,
    Refused,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum DeviceEvent {
    Connected,
    /// A message from the server that matches the contract.
    Message {
        data: String,
    },
    Retrying {
        after_ms: u64,
        sign_in_needed: bool,
    },
    /// The connection is over and will not be retried.
    Stopped {
        reason: StopReason,
    },
}

enum Ended {
    Stopped(StopReason),
    Dropped {
        was_connected: bool,
        sign_in_needed: bool,
    },
}

struct Active {
    id: String,
    task: JoinHandle<()>,
    outgoing: mpsc::Sender<String>,
}

/// The app keeps one device connection at a time.
#[derive(Default)]
pub struct DeviceSocket {
    active: Mutex<Option<Active>>,
}

impl DeviceSocket {
    fn active(&self) -> MutexGuard<'_, Option<Active>> {
        self.active.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn open(
        &self,
        client: Client,
        connection_id: String,
        base_url: &str,
        device_id: &str,
        timings: Timings,
        emit: impl Fn(DeviceEvent) + Send + Sync + 'static,
    ) -> Result<(), String> {
        let url = validated_url(base_url, DEVICE_PATH)?;
        let device_id = device_id.to_owned();
        let (outgoing, queued) = mpsc::channel(OUTGOING_CAPACITY);
        let task = tauri::async_runtime::spawn(async move {
            keep_connected(client, url, device_id, queued, timings, emit).await;
        });
        let next = Active {
            id: connection_id,
            task,
            outgoing,
        };
        if let Some(previous) = self.active().replace(next) {
            previous.task.abort();
        }
        Ok(())
    }

    fn send(&self, connection_id: &str, message: String) -> Result<(), String> {
        parse_device_message(&message).map_err(|_| "Invalid device message")?;
        match self.active().as_ref() {
            Some(active) if active.id == connection_id => active
                .outgoing
                .try_send(message)
                .map_err(|_| "The device connection is not ready".to_owned()),
            _ => Err("The device connection is closed".to_owned()),
        }
    }

    fn close(&self, connection_id: &str) {
        let mut active = self.active();
        if let Some(open) = active.take_if(|open| open.id == connection_id) {
            open.task.abort();
        }
    }
}

async fn keep_connected(
    client: Client,
    url: Url,
    device_id: String,
    mut queued: mpsc::Receiver<String>,
    timings: Timings,
    emit: impl Fn(DeviceEvent),
) {
    let mut failures = 0;
    loop {
        // An answer to a call from an earlier connection would be ignored.
        while queued.try_recv().is_ok() {}
        match serve(&client, &url, &device_id, &mut queued, timings, &emit).await {
            Ended::Stopped(reason) => {
                log::info!("device connection stopped: {reason:?}");
                emit(DeviceEvent::Stopped { reason });
                return;
            }
            Ended::Dropped {
                was_connected,
                sign_in_needed,
            } => {
                if was_connected {
                    failures = 0;
                }
                let delay = timings.retry_delay(failures);
                failures = failures.saturating_add(1);
                log::info!(
                    "device connection lost; retrying in {} ms (sign-in needed: {sign_in_needed})",
                    delay.as_millis()
                );
                emit(DeviceEvent::Retrying {
                    after_ms: delay.as_millis() as u64,
                    sign_in_needed,
                });
                sleep(delay).await;
            }
        }
    }
}

/// Runs one connection until it ends. It counts as connected once the server
/// has sent something, so a server that accepts and then refuses does not reset
/// the retry delay.
async fn serve(
    client: &Client,
    url: &Url,
    device_id: &str,
    queued: &mut mpsc::Receiver<String>,
    timings: Timings,
    emit: &impl Fn(DeviceEvent),
) -> Ended {
    let dropped = |was_connected| Ended::Dropped {
        was_connected,
        sign_in_needed: false,
    };
    let request = client
        .get(url.clone())
        .header("x-trace-client", "desktop")
        .header("x-trace-device-id", device_id)
        .upgrade();
    let Ok(Ok(response)) = timeout(timings.silence, request.send()).await else {
        return dropped(false);
    };
    if response.status() == StatusCode::FORBIDDEN {
        return Ended::Stopped(StopReason::Refused);
    }
    let Ok(Ok(mut socket)) = timeout(timings.silence, response.into_websocket()).await else {
        return dropped(false);
    };

    let mut heartbeat = interval(timings.heartbeat);
    let mut heard_at = Instant::now();
    let mut connected = false;
    // A send on a dead network can hang, so it is bounded like a silence.
    macro_rules! write {
        ($text:expr) => {
            match timeout(timings.silence, socket.send(Frame::Text($text))).await {
                Ok(Ok(())) => {}
                _ => return dropped(connected),
            }
        };
    }

    loop {
        tokio::select! {
            _ = heartbeat.tick() => write!(HEARTBEAT_MESSAGE.to_owned()),
            Some(message) = queued.recv() => write!(message),
            _ = sleep_until(heard_at + timings.silence) => return dropped(connected),
            incoming = socket.next() => {
                heard_at = Instant::now();
                match incoming {
                    Some(Ok(Frame::Text(text))) => match parse_server_message(&text) {
                        Ok(message) => {
                            if !connected {
                                connected = true;
                                emit(DeviceEvent::Connected);
                            }
                            if !matches!(message, ServerMessage::Heartbeat {}) {
                                emit(DeviceEvent::Message { data: text });
                            }
                        }
                        Err(_) => log::warn!("ignored a device message outside the contract"),
                    },
                    Some(Ok(Frame::Close { code, .. })) => {
                        return match u16::from(code) {
                            CLOSE_IDLE => Ended::Stopped(StopReason::Idle),
                            CLOSE_REPLACED => Ended::Stopped(StopReason::Replaced),
                            CLOSE_REFUSED => Ended::Stopped(StopReason::Refused),
                            CLOSE_UNAUTHORIZED => Ended::Dropped {
                                was_connected: connected,
                                sign_in_needed: true,
                            },
                            _ => dropped(connected),
                        };
                    }
                    Some(Ok(_)) => {}
                    Some(Err(_)) | None => return dropped(connected),
                }
            }
        }
    }
}

// Synchronous so that they run in the order the page calls them.
#[tauri::command]
pub fn desktop_device_open(
    app: AppHandle,
    socket: State<'_, DeviceSocket>,
    http: State<'_, DesktopHttp>,
    connection_id: String,
    base_url: String,
    on_event: Channel<DeviceEvent>,
) -> Result<(), String> {
    let device_id = device_id(&app)?;
    socket.open(
        http.client.clone(),
        connection_id,
        &base_url,
        &device_id,
        Timings::default(),
        move |event| {
            let _ = on_event.send(event);
        },
    )
}

#[tauri::command]
pub fn desktop_device_send(
    socket: State<'_, DeviceSocket>,
    connection_id: String,
    message: String,
) -> Result<(), String> {
    socket.send(&connection_id, message)
}

#[tauri::command]
pub fn desktop_device_close(socket: State<'_, DeviceSocket>, connection_id: String) {
    socket.close(&connection_id);
}

#[cfg(test)]
mod tests {
    use std::{
        net::{TcpListener, TcpStream},
        sync::mpsc,
        thread,
        time::Duration,
    };

    use super::{DeviceEvent, DeviceSocket, StopReason, Timings};
    use crate::desktop_http::DesktopHttp;
    use tungstenite::{
        Message, WebSocket,
        handshake::server::{ErrorResponse, Request, Response},
        protocol::{CloseFrame, frame::coding::CloseCode},
    };

    const PATIENCE: Duration = Duration::from_secs(5);
    const DEVICE: &str = "0199f2c4-7a10-7c3e-9b1e-0000000000d1";
    const HEARTBEAT: &str = r#"{"type":"heartbeat"}"#;
    const CALL: &str = concat!(
        r#"{"type":"tool_call","id":"call-1","review_id":"review-1","#,
        r#""action":"read_file","parameters":{"path":"a"}}"#
    );

    fn timings() -> Timings {
        Timings {
            heartbeat: Duration::from_millis(50),
            silence: Duration::from_secs(5),
            first_retry: Duration::from_millis(10),
            max_retry: Duration::from_millis(40),
        }
    }

    fn client(name: &str) -> reqwest::Client {
        let file = std::env::temp_dir()
            .join(format!("trace-device-{}-{name}", std::process::id()))
            .join("session-cookies.json");
        DesktopHttp::open(file).expect("client").client
    }

    fn server() -> (TcpListener, String) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("test server");
        let base_url = format!("http://{}", listener.local_addr().expect("address"));
        (listener, base_url)
    }

    fn accept(listener: &TcpListener) -> (WebSocket<TcpStream>, Vec<(String, String)>) {
        let (stream, _) = listener.accept().expect("connection");
        let mut headers = Vec::new();
        let socket = tungstenite::accept_hdr(stream, |request: &Request, response: Response| {
            headers.push(("path".to_owned(), request.uri().path().to_owned()));
            for (name, value) in request.headers() {
                headers.push((
                    name.to_string(),
                    value.to_str().unwrap_or_default().to_owned(),
                ));
            }
            Ok::<_, ErrorResponse>(response)
        })
        .expect("handshake");
        (socket, headers)
    }

    fn read_text(socket: &mut WebSocket<TcpStream>) -> String {
        loop {
            match socket.read().expect("message") {
                Message::Text(text) => return text.to_string(),
                _ => continue,
            }
        }
    }

    /// The next message that is not a heartbeat.
    fn read_answer(socket: &mut WebSocket<TcpStream>) -> String {
        loop {
            let text = read_text(socket);
            if text != HEARTBEAT {
                return text;
            }
        }
    }

    fn say(socket: &mut WebSocket<TcpStream>, text: &str) {
        socket.send(Message::text(text)).expect("send");
    }

    fn close(socket: &mut WebSocket<TcpStream>, code: u16) {
        socket
            .close(Some(CloseFrame {
                code: CloseCode::from(code),
                reason: "".into(),
            }))
            .expect("close");
        while socket.read().is_ok() {}
    }

    struct Opened {
        device: DeviceSocket,
        events: mpsc::Receiver<DeviceEvent>,
    }

    impl Opened {
        fn next(&self) -> DeviceEvent {
            self.events.recv_timeout(PATIENCE).expect("event")
        }
    }

    fn open(name: &str, base_url: &str, timings: Timings) -> Opened {
        let device = DeviceSocket::default();
        let (sender, events) = mpsc::channel();
        device
            .open(
                client(name),
                "one".to_owned(),
                base_url,
                DEVICE,
                timings,
                move |event| {
                    let _ = sender.send(event);
                },
            )
            .expect("open");
        Opened { device, events }
    }

    fn retrying(after_ms: u64, sign_in_needed: bool) -> DeviceEvent {
        DeviceEvent::Retrying {
            after_ms,
            sign_in_needed,
        }
    }

    #[test]
    fn retries_after_ten_seconds_doubling_up_to_five_minutes() {
        let delays: Vec<u64> = (0..7)
            .map(|failures| Timings::default().retry_delay(failures).as_secs())
            .collect();

        assert_eq!(delays, vec![10, 20, 40, 80, 160, 300, 300]);
        assert_eq!(Timings::default().retry_delay(u32::MAX).as_secs(), 300);
    }

    #[test]
    fn connects_as_the_desktop_app_and_passes_calls_and_answers() {
        let (listener, base_url) = server();
        let server = thread::spawn(move || {
            let (mut socket, headers) = accept(&listener);
            assert_eq!(read_text(&mut socket), HEARTBEAT);
            say(&mut socket, HEARTBEAT);
            say(&mut socket, CALL);
            let answer = read_answer(&mut socket);
            (headers, answer)
        });
        let opened = open("calls", &base_url, timings());

        assert_eq!(opened.next(), DeviceEvent::Connected);
        assert_eq!(
            opened.next(),
            DeviceEvent::Message {
                data: CALL.to_owned()
            }
        );
        let answer = r#"{"type":"tool_result","id":"call-1","ok":true,"result":{"content":"x"}}"#;
        opened.device.send("one", answer.to_owned()).expect("send");

        let (headers, received) = server.join().expect("server");
        assert_eq!(received, answer);
        for expected in [
            ("path", "/api/v1/device/connect"),
            ("x-trace-client", "desktop"),
            ("x-trace-device-id", DEVICE),
        ] {
            assert!(
                headers
                    .iter()
                    .any(|(name, value)| name == expected.0 && value == expected.1),
                "{expected:?} missing"
            );
        }
        assert!(!headers.iter().any(|(name, _)| name == "origin"));
    }

    #[test]
    fn refuses_to_send_anything_outside_the_contract() {
        let (listener, base_url) = server();
        thread::spawn(move || {
            let (mut socket, _) = accept(&listener);
            while socket.read().is_ok() {}
        });
        let opened = open("contract", &base_url, timings());

        for message in [
            r#"{"type":"upload","files":[]}"#,
            r#"{"type":"tool_result","id":"1","ok":true,"result":{},"path":"/home/x"}"#,
            "not json",
        ] {
            assert!(opened.device.send("one", message.to_owned()).is_err());
        }
        assert!(opened.device.send("another", HEARTBEAT.to_owned()).is_err());
    }

    #[test]
    fn backs_off_until_the_server_answers_and_then_starts_again() {
        let (listener, base_url) = server();
        thread::spawn(move || {
            for _ in 0..4 {
                drop(listener.accept().expect("connection"));
            }
            let (mut socket, _) = accept(&listener);
            say(&mut socket, HEARTBEAT);
            drop(socket);
            let (mut socket, _) = accept(&listener);
            say(&mut socket, HEARTBEAT);
            while socket.read().is_ok() {}
        });
        let opened = open("backoff", &base_url, timings());

        for expected in [10, 20, 40, 40] {
            assert_eq!(opened.next(), retrying(expected, false));
        }
        assert_eq!(opened.next(), DeviceEvent::Connected);
        assert_eq!(opened.next(), retrying(10, false));
        assert_eq!(opened.next(), DeviceEvent::Connected);
    }

    #[test]
    fn stays_closed_when_the_server_ends_an_unused_or_replaced_connection() {
        for (code, reason) in [
            (4001, StopReason::Idle),
            (4002, StopReason::Replaced),
            (1008, StopReason::Refused),
        ] {
            let (listener, base_url) = server();
            let (again, connected_again) = mpsc::channel();
            thread::spawn(move || {
                let (mut socket, _) = accept(&listener);
                say(&mut socket, HEARTBEAT);
                close(&mut socket, code);
                if listener.accept().is_ok() {
                    let _ = again.send(());
                }
            });
            let opened = open(&format!("stop-{code}"), &base_url, timings());

            assert_eq!(opened.next(), DeviceEvent::Connected);
            assert_eq!(opened.next(), DeviceEvent::Stopped { reason });
            assert!(
                connected_again
                    .recv_timeout(Duration::from_millis(200))
                    .is_err()
            );
        }
    }

    #[test]
    fn asks_for_a_new_sign_in_when_the_server_wants_one() {
        let (listener, base_url) = server();
        thread::spawn(move || {
            for _ in 0..2 {
                let (mut socket, _) = accept(&listener);
                close(&mut socket, 4401);
            }
        });
        let opened = open("sign-in", &base_url, timings());

        // Not counted as a success, so the delay keeps growing.
        assert_eq!(opened.next(), retrying(10, true));
        assert_eq!(opened.next(), retrying(20, true));
    }

    #[test]
    fn stops_when_the_handshake_is_refused() {
        let (listener, base_url) = server();
        thread::spawn(move || {
            use std::io::{Read, Write};
            let (mut stream, _) = listener.accept().expect("connection");
            let _ = stream.read(&mut [0; 4096]);
            let _ = stream.write_all(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
        });
        let opened = open("refused", &base_url, timings());

        assert_eq!(
            opened.next(),
            DeviceEvent::Stopped {
                reason: StopReason::Refused
            }
        );
    }

    #[test]
    fn reconnects_when_the_server_goes_quiet() {
        let (listener, base_url) = server();
        thread::spawn(move || {
            let (mut socket, _) = accept(&listener);
            say(&mut socket, HEARTBEAT);
            while socket.read().is_ok() {}
        });
        let opened = open(
            "quiet",
            &base_url,
            Timings {
                silence: Duration::from_millis(300),
                ..timings()
            },
        );

        assert_eq!(opened.next(), DeviceEvent::Connected);
        assert_eq!(opened.next(), retrying(10, false));
    }

    #[test]
    fn closing_drops_the_connection() {
        let (listener, base_url) = server();
        let (closed, was_closed) = mpsc::channel();
        thread::spawn(move || {
            let (mut socket, _) = accept(&listener);
            say(&mut socket, HEARTBEAT);
            while socket.read().is_ok() {}
            let _ = closed.send(());
        });
        let opened = open("close", &base_url, timings());
        assert_eq!(opened.next(), DeviceEvent::Connected);

        opened.device.close("one");

        assert_eq!(was_closed.recv_timeout(PATIENCE), Ok(()));
    }

    #[test]
    fn refuses_to_connect_to_another_host() {
        let device = DeviceSocket::default();

        let result = device.open(
            client("host"),
            "one".to_owned(),
            "https://example.com",
            DEVICE,
            timings(),
            |_| {},
        );

        assert!(result.is_err());
    }
}

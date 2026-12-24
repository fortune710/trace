use std::sync::{MutexGuard, PoisonError};

use reqwest::{Client, Url};
use serde::Serialize;
use tauri::{State, async_runtime::JoinHandle, ipc::Channel};

use crate::desktop_http::{DesktopHttp, validated_url};

const STREAM_PATH: &str = "/api/v1/notifications/stream";

/// The app has one window, so it keeps one stream at a time.
pub type ActiveStream = Option<(String, JoinHandle<()>)>;

#[derive(Debug, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum StreamEvent {
    Open,
    Notification { data: String },
    End,
}

/// Turns the bytes of a server-sent event stream into notification payloads.
#[derive(Default)]
struct NotificationParser {
    buffer: Vec<u8>,
}

impl NotificationParser {
    fn push(&mut self, chunk: &[u8]) -> Vec<String> {
        self.buffer.extend_from_slice(chunk);
        let mut payloads = Vec::new();
        // Split on bytes, so a character cut in two by the network stays intact.
        while let Some(end) = self.buffer.windows(2).position(|pair| pair == b"\n\n") {
            let event: Vec<u8> = self.buffer.drain(..end + 2).collect();
            payloads.extend(notification_data(&String::from_utf8_lossy(&event)));
        }
        payloads
    }
}

fn notification_data(event: &str) -> Option<String> {
    if !event.lines().any(|line| line == "event: notification") {
        return None;
    }

    let data = event
        .lines()
        .filter_map(|line| line.strip_prefix("data: "))
        .collect::<Vec<_>>()
        .join("\n");

    (!data.is_empty()).then_some(data)
}

async fn listen(client: Client, url: Url, emit: &impl Fn(StreamEvent)) {
    let request = client.get(url).header("accept", "text/event-stream");
    let Ok(mut response) = request.send().await else {
        return;
    };
    if !response.status().is_success() {
        return;
    }

    emit(StreamEvent::Open);
    let mut parser = NotificationParser::default();
    while let Ok(Some(chunk)) = response.chunk().await {
        for data in parser.push(&chunk) {
            emit(StreamEvent::Notification { data });
        }
    }
}

impl DesktopHttp {
    fn stream(&self) -> MutexGuard<'_, ActiveStream> {
        self.stream.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Sends events to `emit` until the connection ends or the stream is closed.
    fn open_stream(
        &self,
        stream_id: String,
        base_url: &str,
        emit: impl Fn(StreamEvent) + Send + Sync + 'static,
    ) -> Result<(), String> {
        let url = validated_url(base_url, STREAM_PATH)?;
        let client = self.client.clone();
        let task = tauri::async_runtime::spawn(async move {
            listen(client, url, &emit).await;
            emit(StreamEvent::End);
        });
        if let Some((_, previous)) = self.stream().replace((stream_id, task)) {
            previous.abort();
        }
        Ok(())
    }

    fn close_stream(&self, stream_id: &str) {
        let mut stream = self.stream();
        if stream.as_ref().is_some_and(|(id, _)| id == stream_id)
            && let Some((_, task)) = stream.take()
        {
            task.abort();
        }
    }
}

// These two commands are synchronous so that they run in the order the page calls them.
#[tauri::command]
pub fn desktop_notifications_open(
    state: State<'_, DesktopHttp>,
    stream_id: String,
    base_url: String,
    on_event: Channel<StreamEvent>,
) -> Result<(), String> {
    state.open_stream(stream_id, &base_url, move |event| {
        let _ = on_event.send(event);
    })
}

#[tauri::command]
pub fn desktop_notifications_close(state: State<'_, DesktopHttp>, stream_id: String) {
    state.close_stream(&stream_id);
}

#[cfg(test)]
mod tests {
    use std::{
        io::{Read, Write},
        net::TcpListener,
        sync::mpsc,
        time::Duration,
    };

    use super::{NotificationParser, StreamEvent};
    use crate::desktop_http::DesktopHttp;

    const PATIENCE: Duration = Duration::from_secs(5);

    fn client(name: &str) -> DesktopHttp {
        let file = std::env::temp_dir()
            .join(format!("trace-stream-{}-{name}", std::process::id()))
            .join("session-cookies.json");
        DesktopHttp::open(file).expect("client")
    }

    fn read_request(stream: &mut std::net::TcpStream) -> String {
        let mut buffer = vec![0; 4096];
        let length = stream.read(&mut buffer).expect("request");
        String::from_utf8_lossy(&buffer[..length]).into_owned()
    }

    #[test]
    fn reads_events_split_across_chunks_and_skips_keepalives() {
        let mut parser = NotificationParser::default();
        let accented = "id: 2\nevent: notification\ndata: {\"title\":\"café\"}\n\n".as_bytes();
        // Split inside the two bytes of the accented letter.
        let middle = accented.len() - 5;

        assert!(
            parser
                .push(b": keepalive\n\nid: 1\nevent: notification\ndata: {\"id\"")
                .is_empty()
        );
        assert_eq!(parser.push(b":\"1\"}\n\n"), vec![r#"{"id":"1"}"#]);
        assert!(parser.push(&accented[..middle]).is_empty());
        assert_eq!(
            parser.push(&accented[middle..]),
            vec![r#"{"title":"café"}"#]
        );
        assert!(parser.push(b"event: other\ndata: {}\n\n").is_empty());
    }

    #[test]
    fn reports_the_open_stream_its_notifications_and_its_end() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("test server");
        let base_url = format!("http://{}", listener.local_addr().expect("address"));
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("connection");
            let request = read_request(&mut stream);
            stream
                .write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n\
                      event: notification\ndata: {\"id\":\"1\"}\n\n",
                )
                .expect("reply");
            request
        });
        let (sender, events) = mpsc::channel();
        let http = client("events");

        http.open_stream("one".to_owned(), &base_url, move |event| {
            let _ = sender.send(event);
        })
        .expect("stream");

        assert_eq!(events.recv_timeout(PATIENCE), Ok(StreamEvent::Open));
        assert_eq!(
            events.recv_timeout(PATIENCE),
            Ok(StreamEvent::Notification {
                data: r#"{"id":"1"}"#.to_owned()
            })
        );
        assert_eq!(events.recv_timeout(PATIENCE), Ok(StreamEvent::End));
        let request = server.join().expect("server");
        assert!(request.starts_with("GET /api/v1/notifications/stream "));
    }

    #[test]
    fn ends_without_opening_when_the_server_refuses() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("test server");
        let base_url = format!("http://{}", listener.local_addr().expect("address"));
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("connection");
            read_request(&mut stream);
            stream
                .write_all(b"HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n")
                .expect("reply");
        });
        let (sender, events) = mpsc::channel();
        let http = client("refused");

        http.open_stream("one".to_owned(), &base_url, move |event| {
            let _ = sender.send(event);
        })
        .expect("stream");

        assert_eq!(events.recv_timeout(PATIENCE), Ok(StreamEvent::End));
    }

    #[test]
    fn closing_a_stream_drops_its_connection() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("test server");
        let base_url = format!("http://{}", listener.local_addr().expect("address"));
        let (closed, was_closed) = mpsc::channel();
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("connection");
            read_request(&mut stream);
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n")
                .expect("reply");
            // Reading returns nothing once the other side hangs up.
            let _ = closed.send(stream.read(&mut [0; 1]).unwrap_or(0));
        });
        let (sender, events) = mpsc::channel();
        let http = client("close");
        http.open_stream("one".to_owned(), &base_url, move |event| {
            let _ = sender.send(event);
        })
        .expect("stream");
        assert_eq!(events.recv_timeout(PATIENCE), Ok(StreamEvent::Open));

        http.close_stream("one");

        assert_eq!(was_closed.recv_timeout(PATIENCE), Ok(0));
    }

    #[test]
    fn opening_a_stream_closes_the_previous_one() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("test server");
        let base_url = format!("http://{}", listener.local_addr().expect("address"));
        let (closed, was_closed) = mpsc::channel();
        std::thread::spawn(move || {
            let (mut first, _) = listener.accept().expect("connection");
            read_request(&mut first);
            first
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n")
                .expect("reply");
            let (second, _) = listener.accept().expect("second connection");
            let _ = closed.send(first.read(&mut [0; 1]).unwrap_or(0));
            drop(second);
        });
        let (sender, events) = mpsc::channel();
        let http = client("replace");
        http.open_stream("one".to_owned(), &base_url, move |event| {
            let _ = sender.send(event);
        })
        .expect("stream");
        assert_eq!(events.recv_timeout(PATIENCE), Ok(StreamEvent::Open));

        http.open_stream("two".to_owned(), &base_url, |_| {})
            .expect("second stream");

        assert_eq!(was_closed.recv_timeout(PATIENCE), Ok(0));
    }

    #[test]
    fn refuses_to_stream_from_another_host() {
        let http = client("host");

        let result = http.open_stream("one".to_owned(), "https://example.com", |_| {});

        assert!(result.is_err());
    }
}

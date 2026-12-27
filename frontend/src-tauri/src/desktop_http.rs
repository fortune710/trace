use std::{
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};

use reqwest::{Client, Method, Url, header::HeaderName};
use serde::{Deserialize, Serialize};
use tauri::State;

use crate::{notification_stream::ActiveStream, session_cookies::SessionCookies};

/// The app's requests for data wait for the session check, so a server that
/// accepts one of these and never answers would otherwise hold the app for good.
const SESSION_TIMEOUT: Duration = Duration::from_secs(20);

fn holds_up_the_app(path: &str) -> bool {
    matches!(path, "/auth/session" | "/auth/csrf" | "/auth/refresh")
}

pub struct DesktopHttp {
    pub(crate) client: Client,
    pub(crate) stream: Mutex<ActiveStream>,
}

impl DesktopHttp {
    pub fn open(cookie_file: PathBuf) -> Result<Self, reqwest::Error> {
        let cookies = Arc::new(SessionCookies::load(cookie_file));
        let client = Client::builder()
            .cookie_provider(cookies)
            .redirect(reqwest::redirect::Policy::none())
            .build()?;
        Ok(Self {
            client,
            stream: Mutex::default(),
        })
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopRequest {
    base_url: String,
    path: String,
    method: String,
    headers: std::collections::HashMap<String, String>,
    body: Option<DesktopBody>,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum DesktopBody {
    Text { value: String },
    Multipart { fields: Vec<MultipartField> },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MultipartField {
    name: String,
    value: serde_json::Value,
    filename: Option<String>,
    content_type: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopResponse {
    status: u16,
    body: String,
    retry_after: Option<String>,
    request_id: Option<String>,
}

pub(crate) fn validated_url(base_url: &str, path: &str) -> Result<Url, String> {
    let parsed_base = Url::parse(base_url).map_err(|_| "Invalid desktop API host")?;
    let local_debug_origin = cfg!(debug_assertions)
        && parsed_base.scheme() == "http"
        && matches!(parsed_base.host_str(), Some("localhost" | "127.0.0.1"))
        && parsed_base.port().is_some()
        && parsed_base.path() == "/"
        && parsed_base.query().is_none()
        && parsed_base.fragment().is_none()
        && parsed_base.username().is_empty()
        && parsed_base.password().is_none();
    let allowed = base_url == "https://traceapi.fortunealebiosu.dev" || local_debug_origin;
    if !allowed {
        return Err("Invalid desktop API host".into());
    }
    if !path.starts_with('/')
        || path.starts_with("//")
        || path.contains(['\\', '#'])
        || path
            .split('?')
            .next()
            .unwrap_or("")
            .split('/')
            .any(|part| part == ".." || part == ".")
        || !(path.starts_with("/auth/") || path.starts_with("/api/v1/"))
    {
        return Err("Invalid desktop API path".into());
    }
    let url =
        Url::parse(&format!("{}{}", base_url, path)).map_err(|_| "Invalid desktop API path")?;
    if !(url.path().starts_with("/auth/") || url.path().starts_with("/api/v1/")) {
        return Err("Invalid desktop API path".into());
    }
    Ok(url)
}

#[tauri::command]
pub async fn desktop_http_request(
    state: State<'_, DesktopHttp>,
    request: DesktopRequest,
) -> Result<DesktopResponse, String> {
    send(&state.client, request, SESSION_TIMEOUT).await
}

async fn send(
    client: &Client,
    request: DesktopRequest,
    session_timeout: Duration,
) -> Result<DesktopResponse, String> {
    let url = validated_url(&request.base_url, &request.path)?;
    let method = match request.method.as_str() {
        "GET" => Method::GET,
        "POST" => Method::POST,
        "PATCH" => Method::PATCH,
        "DELETE" => Method::DELETE,
        _ => return Err("Unsupported desktop API method".into()),
    };
    let mut builder = client.request(method, url);
    // Only these: the notification stream uses this client and stays open.
    if holds_up_the_app(&request.path) {
        builder = builder.timeout(session_timeout);
    }
    for (name, value) in request.headers {
        let normalized = name.to_ascii_lowercase();
        if !matches!(
            normalized.as_str(),
            "content-type" | "x-csrf-token" | "idempotency-key"
        ) {
            return Err("Unsupported desktop API header".into());
        }
        let header_name = HeaderName::from_bytes(normalized.as_bytes())
            .map_err(|_| "Invalid desktop API header")?;
        builder = builder.header(header_name, value);
    }
    if let Some(body) = request.body {
        builder = match body {
            DesktopBody::Text { value } => builder.body(value),
            DesktopBody::Multipart { fields } => {
                let mut form = reqwest::multipart::Form::new();
                for field in fields {
                    let part = if let Some(text) = field.value.as_str() {
                        reqwest::multipart::Part::text(text.to_owned())
                    } else {
                        let bytes: Vec<u8> = serde_json::from_value(field.value)
                            .map_err(|_| "Invalid desktop multipart field")?;
                        let mut part = reqwest::multipart::Part::bytes(bytes);
                        if let Some(filename) = field.filename {
                            part = part.file_name(filename);
                        }
                        if let Some(content_type) = field.content_type {
                            part = part
                                .mime_str(&content_type)
                                .map_err(|_| "Invalid desktop multipart type")?;
                        }
                        part
                    };
                    form = form.part(field.name, part);
                }
                builder.multipart(form)
            }
        };
    }
    let response = builder
        .send()
        .await
        .map_err(|_| "Desktop API request failed")?;
    let status = response.status().as_u16();
    let retry_after = response
        .headers()
        .get("retry-after")
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    let request_id = response
        .headers()
        .get("x-request-id")
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    let body = response
        .text()
        .await
        .map_err(|_| "Desktop API response failed")?;
    Ok(DesktopResponse {
        status,
        body,
        retry_after,
        request_id,
    })
}

#[cfg(test)]
mod tests {
    use std::{
        collections::HashMap,
        io::{Read, Write},
        net::TcpListener,
        path::PathBuf,
        sync::mpsc,
        time::Duration,
    };

    use tauri::async_runtime::block_on;

    use super::{
        DesktopHttp, DesktopRequest, DesktopResponse, SESSION_TIMEOUT, holds_up_the_app, send,
        validated_url,
    };

    const SIGN_IN: &str = "HTTP/1.1 200 OK\r\n\
        Set-Cookie: trace_refresh=refresh-secret; Max-Age=600; Path=/auth; HttpOnly\r\n\
        Content-Length: 2\r\nConnection: close\r\n\r\n{}";
    const SIGN_OUT: &str = "HTTP/1.1 200 OK\r\n\
        Set-Cookie: trace_refresh=; Max-Age=0; Path=/auth\r\n\
        Content-Length: 2\r\nConnection: close\r\n\r\n{}";
    const OK: &str = "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}";

    /// Answers one request with each reply and records what it received.
    fn server(replies: Vec<&'static str>) -> (String, mpsc::Receiver<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("test server");
        let base_url = format!("http://{}", listener.local_addr().expect("address"));
        let (sender, receiver) = mpsc::channel();
        std::thread::spawn(move || {
            for reply in replies {
                let (mut stream, _) = listener.accept().expect("connection");
                let mut buffer = vec![0; 4096];
                let length = stream.read(&mut buffer).expect("request");
                let request = String::from_utf8_lossy(&buffer[..length]).to_lowercase();
                sender.send(request).expect("record request");
                stream.write_all(reply.as_bytes()).expect("reply");
            }
        });
        (base_url, receiver)
    }

    fn cookie_file(name: &str) -> PathBuf {
        let directory =
            std::env::temp_dir().join(format!("trace-http-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&directory);
        directory.join("session-cookies.json")
    }

    fn get(http: &DesktopHttp, base_url: &str) -> DesktopResponse {
        let request = DesktopRequest {
            base_url: base_url.to_owned(),
            path: "/auth/session".to_owned(),
            method: "GET".to_owned(),
            headers: HashMap::new(),
            body: None,
        };
        block_on(send(&http.client, request, SESSION_TIMEOUT)).expect("response")
    }

    #[test]
    fn keeps_session_cookies_after_the_app_restarts() {
        let file = cookie_file("restart");
        let (base_url, requests) = server(vec![SIGN_IN, OK]);

        get(
            &DesktopHttp::open(file.clone()).expect("first launch"),
            &base_url,
        );
        get(&DesktopHttp::open(file).expect("second launch"), &base_url);

        requests.recv().expect("sign-in request");
        let after_restart = requests.recv().expect("request after restart");
        assert!(after_restart.contains("cookie: trace_refresh=refresh-secret"));
    }

    #[test]
    fn forgets_a_cookie_the_server_deletes() {
        let file = cookie_file("sign-out");
        let (base_url, requests) = server(vec![SIGN_IN, SIGN_OUT, OK]);
        let http = DesktopHttp::open(file.clone()).expect("first launch");

        get(&http, &base_url);
        get(&http, &base_url);
        get(
            &DesktopHttp::open(file.clone()).expect("second launch"),
            &base_url,
        );

        let requests: Vec<String> = requests.iter().collect();
        assert!(!requests[2].contains("trace_refresh"));
        let saved = std::fs::read_to_string(file).expect("cookie file");
        assert!(!saved.contains("refresh-secret"));
    }

    #[test]
    fn starts_signed_out_when_the_cookie_file_is_damaged() {
        let file = cookie_file("damaged");
        std::fs::create_dir_all(file.parent().expect("directory")).expect("directory");
        std::fs::write(&file, "not json").expect("damaged file");
        let (base_url, requests) = server(vec![SIGN_IN, OK]);

        let http = DesktopHttp::open(file.clone()).expect("launch");
        get(&http, &base_url);
        get(&DesktopHttp::open(file).expect("next launch"), &base_url);

        assert!(!requests.recv().expect("first request").contains("cookie:"));
        assert!(
            requests
                .recv()
                .expect("second request")
                .contains("refresh-secret")
        );
    }

    #[cfg(unix)]
    #[test]
    fn saves_cookies_readable_only_by_their_owner() {
        use std::os::unix::fs::PermissionsExt;

        let file = cookie_file("permissions");
        let (base_url, _requests) = server(vec![SIGN_IN]);

        get(&DesktopHttp::open(file.clone()).expect("launch"), &base_url);

        let mode = std::fs::metadata(file)
            .expect("cookie file")
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);
    }

    #[test]
    fn never_returns_cookies_to_the_page() {
        let (base_url, _requests) = server(vec![SIGN_IN]);
        let http = DesktopHttp::open(cookie_file("page")).expect("launch");

        let response = get(&http, &base_url);

        let returned = serde_json::to_string(&response).expect("serialized response");
        assert!(!returned.contains("refresh-secret"));
    }

    #[test]
    fn gives_up_on_a_session_request_that_is_never_answered() {
        // Listening, so the request connects, but nothing ever replies.
        let listener = TcpListener::bind("127.0.0.1:0").expect("test server");
        let base_url = format!("http://{}", listener.local_addr().expect("address"));
        let http = DesktopHttp::open(cookie_file("stalled")).expect("launch");
        let request = DesktopRequest {
            base_url,
            path: "/auth/session".to_owned(),
            method: "GET".to_owned(),
            headers: HashMap::new(),
            body: None,
        };

        let result = block_on(send(&http.client, request, Duration::from_millis(100)));

        assert!(result.is_err());
    }

    #[test]
    fn bounds_only_the_session_requests() {
        for path in ["/auth/session", "/auth/csrf", "/auth/refresh"] {
            assert!(holds_up_the_app(path), "{path}");
        }
        for path in [
            "/auth/login",
            "/api/v1/projects",
            "/api/v1/notifications/stream",
        ] {
            assert!(!holds_up_the_app(path), "{path}");
        }
    }

    #[test]
    fn accepts_a_relative_api_path_on_the_approved_host() {
        let url = validated_url("https://traceapi.fortunealebiosu.dev", "/auth/session")
            .expect("approved API path");
        assert_eq!(
            url.as_str(),
            "https://traceapi.fortunealebiosu.dev/auth/session"
        );
    }

    #[test]
    fn rejects_external_hosts_and_path_traversal() {
        assert!(validated_url("https://example.com", "/auth/session").is_err());
        assert!(
            validated_url(
                "https://traceapi.fortunealebiosu.dev",
                "//example.com/auth/session"
            )
            .is_err()
        );
        assert!(
            validated_url(
                "https://traceapi.fortunealebiosu.dev",
                "/auth/../api/v1/projects"
            )
            .is_err()
        );
    }
}

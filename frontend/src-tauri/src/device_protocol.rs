//! Messages between the server and this app while it answers for a local folder.
//! Nothing outside the contract is accepted or sent. The shared examples are in
//! `backend/device_bridge/fixtures/contract.json`.

use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::Value;

pub const MAX_PATHS: u32 = 500;
const MAX_IDENTIFIER_CHARS: usize = 64;
const MAX_PATH_CHARS: usize = 1024;
const MAX_QUERY_CHARS: usize = 1000;
const MAX_ERROR_CODE_CHARS: usize = 64;
const CODE_MAP_KINDS: [&str; 8] = [
    "file",
    "route",
    "policy_or_disclosure",
    "integration_reference",
    "import",
    "function",
    "outbound_request",
    "rule_hit",
];

/// A message outside the contract. It never carries the message itself.
#[derive(Debug, PartialEq, Eq)]
pub struct ProtocolError;

#[derive(Debug, Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum ServerMessage {
    ToolCall {
        id: String,
        review_id: String,
        action: String,
        parameters: Value,
    },
    ReviewClosed {
        review_id: String,
    },
    Heartbeat {},
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ToolError {
    pub code: String,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum DeviceMessage {
    ToolResult {
        id: String,
        ok: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        result: Option<Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<ToolError>,
    },
    Heartbeat {},
}

// `deserialize_with` makes a nullable field required, as the other two sides do.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ListPathsParameters {
    #[serde(deserialize_with = "Option::deserialize")]
    path_prefix: Option<String>,
    max_results: u32,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReadFileParameters {
    path: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SearchCodeParameters {
    query: String,
    #[serde(deserialize_with = "Option::deserialize")]
    path_prefix: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct QueryCodeMapParameters {
    #[serde(deserialize_with = "Option::deserialize")]
    kind: Option<String>,
    #[serde(deserialize_with = "Option::deserialize")]
    path_prefix: Option<String>,
}

fn within(value: &str, max_chars: usize) -> bool {
    !value.is_empty() && value.chars().count() <= max_chars
}

fn optional_path(value: &Option<String>) -> bool {
    value
        .as_deref()
        .is_none_or(|path| within(path, MAX_PATH_CHARS))
}

fn parameters<T: DeserializeOwned>(value: &Value) -> Result<T, ProtocolError> {
    T::deserialize(value).map_err(|_| ProtocolError)
}

fn valid_call(action: &str, value: &Value) -> Result<bool, ProtocolError> {
    Ok(match action {
        "list_paths" => {
            let call: ListPathsParameters = parameters(value)?;
            optional_path(&call.path_prefix) && (1..=MAX_PATHS).contains(&call.max_results)
        }
        "read_file" => {
            let call: ReadFileParameters = parameters(value)?;
            within(&call.path, MAX_PATH_CHARS)
        }
        "search_code" => {
            let call: SearchCodeParameters = parameters(value)?;
            within(&call.query, MAX_QUERY_CHARS) && optional_path(&call.path_prefix)
        }
        "query_code_map" => {
            let call: QueryCodeMapParameters = parameters(value)?;
            call.kind
                .as_deref()
                .is_none_or(|kind| CODE_MAP_KINDS.contains(&kind))
                && optional_path(&call.path_prefix)
        }
        _ => false,
    })
}

pub fn parse_server_message(text: &str) -> Result<ServerMessage, ProtocolError> {
    let message: ServerMessage = serde_json::from_str(text).map_err(|_| ProtocolError)?;
    let valid = match &message {
        ServerMessage::ToolCall {
            id,
            review_id,
            action,
            parameters,
        } => {
            within(id, MAX_IDENTIFIER_CHARS)
                && within(review_id, MAX_IDENTIFIER_CHARS)
                && valid_call(action, parameters)?
        }
        ServerMessage::ReviewClosed { review_id } => within(review_id, MAX_IDENTIFIER_CHARS),
        ServerMessage::Heartbeat {} => true,
    };
    valid.then_some(message).ok_or(ProtocolError)
}

pub fn parse_device_message(text: &str) -> Result<DeviceMessage, ProtocolError> {
    let message: DeviceMessage = serde_json::from_str(text).map_err(|_| ProtocolError)?;
    let valid = match &message {
        DeviceMessage::ToolResult {
            id,
            ok,
            result,
            error,
        } => {
            within(id, MAX_IDENTIFIER_CHARS)
                && match (ok, result, error) {
                    (true, Some(result), None) => result.is_object(),
                    // A code, never free text: a message could name a folder.
                    (false, None, Some(error)) => {
                        within(&error.code, MAX_ERROR_CODE_CHARS)
                            && error.code.bytes().all(|byte| {
                                byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_'
                            })
                    }
                    _ => false,
                }
        }
        DeviceMessage::Heartbeat {} => true,
    };
    valid.then_some(message).ok_or(ProtocolError)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    fn contract() -> Value {
        serde_json::from_str(include_str!(
            "../../../backend/device_bridge/fixtures/contract.json"
        ))
        .expect("shared fixtures")
    }

    fn cases(section: &str, validity: &str) -> Vec<(String, String)> {
        contract()[section][validity]
            .as_array()
            .expect("cases")
            .iter()
            .map(|case| {
                (
                    case["name"].as_str().expect("name").to_owned(),
                    case["message"].to_string(),
                )
            })
            .collect()
    }

    #[test]
    fn accepts_every_valid_server_message_unchanged() {
        for (name, text) in cases("to_device", "valid") {
            let message = parse_server_message(&text).unwrap_or_else(|_| panic!("{name}"));
            assert_eq!(
                serde_json::to_value(&message).unwrap(),
                serde_json::from_str::<Value>(&text).unwrap(),
                "{name}"
            );
        }
    }

    #[test]
    fn rejects_every_invalid_server_message() {
        for (name, text) in cases("to_device", "invalid") {
            assert!(parse_server_message(&text).is_err(), "{name}");
        }
    }

    #[test]
    fn accepts_every_valid_message_to_the_server_unchanged() {
        for (name, text) in cases("to_server", "valid") {
            let message = parse_device_message(&text).unwrap_or_else(|_| panic!("{name}"));
            assert_eq!(
                serde_json::to_value(&message).unwrap(),
                serde_json::from_str::<Value>(&text).unwrap(),
                "{name}"
            );
        }
    }

    #[test]
    fn rejects_every_invalid_message_to_the_server() {
        for (name, text) in cases("to_server", "invalid") {
            assert!(parse_device_message(&text).is_err(), "{name}");
        }
    }

    #[test]
    fn a_rejection_never_repeats_what_was_sent() {
        let error = parse_server_message(r#"{"type":"SECRET-CONTENT"}"#).unwrap_err();

        assert!(!format!("{error:?}").contains("SECRET-CONTENT"));
    }
}

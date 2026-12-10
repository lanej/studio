use serde::Serialize;
use serde_json::Value;

#[derive(Debug, Serialize)]
pub struct QueryError {
    pub code: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<Value>,
}

impl std::fmt::Display for QueryError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for QueryError {}

pub fn failure(code: &str, message: impl Into<String>) -> anyhow::Error {
    QueryError {
        code: code.into(),
        message: message.into(),
        details: None,
    }
    .into()
}

pub fn detailed(code: &str, message: impl Into<String>, details: Value) -> anyhow::Error {
    QueryError {
        code: code.into(),
        message: message.into(),
        details: Some(details),
    }
    .into()
}

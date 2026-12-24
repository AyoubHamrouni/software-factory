use serde::{Deserialize, Serialize};
use std::collections::HashMap;

pub const PROTOCOL_VERSION: u32 = 1;

#[derive(Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "type")]
pub enum IncomingMessage {
    #[serde(rename = "hello")]
    Hello {
        protocol_version: u32,
        #[serde(default)]
        supported_engines: Vec<String>,
    },
    #[serde(rename = "exec")]
    Exec {
        request_id: String,
        task_id: String,
        attempt: u32,
        authority_digest: String,
        argv: Vec<String>,
        cwd: String,
        #[serde(default)]
        env: HashMap<String, String>,
        mounts: Vec<MountSpec>,
        limits: ExecutionLimits,
    },
    #[serde(rename = "cancel")]
    Cancel {
        request_id: String,
        signal: Option<String>,
    },
}

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
pub struct MountSpec {
    pub host_path: String,
    pub guest_path: String,
    pub mode: MountMode,
}

#[derive(Debug, Serialize, Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum MountMode {
    Ro,
    Rw,
}

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
pub struct ExecutionLimits {
    pub timeout_ms: u64,
    pub max_output_bytes: usize,
    pub allow_network: bool,
}

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
pub struct ConfinementMetadata {
    pub engine: String,
    pub engine_version: String,
    pub network_isolated: bool,
    pub filesystem_isolated: bool,
    pub process_isolated: bool,
    pub ro_mounts: Vec<String>,
    pub rw_mounts: Vec<String>,
}

#[derive(Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "type")]
pub enum OutgoingMessage {
    #[serde(rename = "hello_ack")]
    HelloAck {
        protocol_version: u32,
        engine: String,
        engine_version: String,
        confinement: ConfinementMetadata,
    },
    #[serde(rename = "started")]
    Started {
        request_id: String,
        pid: u32,
        timestamp: String,
    },
    #[serde(rename = "output")]
    Output {
        request_id: String,
        stream: String, // "stdout" | "stderr"
        chunk: String,
    },
    #[serde(rename = "terminal")]
    Terminal {
        request_id: String,
        exit_code: Option<i32>,
        signal: Option<String>,
        duration_ms: u64,
        confinement: ConfinementMetadata,
        output_truncated: bool,
        error: Option<String>,
    },
    #[serde(rename = "error")]
    Error {
        request_id: Option<String>,
        message: String,
    },
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_hello_serialization() {
        let msg = IncomingMessage::Hello {
            protocol_version: 1,
            supported_engines: vec!["bwrap".to_string()],
        };
        let serialized = serde_json::to_string(&msg).unwrap();
        let deserialized: IncomingMessage = serde_json::from_str(&serialized).unwrap();
        assert_eq!(msg, deserialized);
    }

    #[test]
    fn test_exec_serialization() {
        let msg = IncomingMessage::Exec {
            request_id: "req-1".to_string(),
            task_id: "task-1".to_string(),
            attempt: 1,
            authority_digest: "auth-digest".to_string(),
            argv: vec!["/bin/echo".to_string(), "hello".to_string()],
            cwd: "/workspace".to_string(),
            env: HashMap::new(),
            mounts: vec![MountSpec {
                host_path: "/host/path".to_string(),
                guest_path: "/workspace".to_string(),
                mode: MountMode::Ro,
            }],
            limits: ExecutionLimits {
                timeout_ms: 5000,
                max_output_bytes: 1024,
                allow_network: false,
            },
        };
        let serialized = serde_json::to_string(&msg).unwrap();
        let deserialized: IncomingMessage = serde_json::from_str(&serialized).unwrap();
        assert_eq!(msg, deserialized);
    }
}

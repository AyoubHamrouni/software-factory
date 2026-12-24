mod engine;
mod protocol;
mod supervisor;

use std::io::{self, BufRead, Write};
use std::sync::Arc;
use std::sync::mpsc::channel;
use std::thread;
use std::time::Duration;

use engine::{build_bwrap_command, detect_engine};
use protocol::{ConfinementMetadata, IncomingMessage, OutgoingMessage, PROTOCOL_VERSION};
use supervisor::{Supervisor, SupervisorEvent};

fn main() {
    let mut stdout = io::stdout();
    let supervisor = Arc::new(Supervisor::new());

    let (stdin_tx, stdin_rx) = channel::<IncomingMessage>();

    // Background thread reading incoming commands from stdin
    thread::spawn(move || {
        let stdin = io::stdin();
        for line in stdin.lock().lines() {
            let line = match line {
                Ok(l) => l,
                Err(_) => break, // EOF
            };
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            match serde_json::from_str::<IncomingMessage>(trimmed) {
                Ok(msg) => {
                    if stdin_tx.send(msg).is_err() {
                        break;
                    }
                }
                Err(e) => {
                    eprintln!("[execution-host] Unparseable input: {}", e);
                }
            }
        }
    });

    while let Ok(msg) = stdin_rx.recv() {
        match msg {
            IncomingMessage::Hello {
                protocol_version,
                supported_engines: _,
            } => {
                if protocol_version != PROTOCOL_VERSION {
                    send_msg(
                        &mut stdout,
                        &OutgoingMessage::Error {
                            request_id: None,
                            message: format!(
                                "Unsupported protocol version {}. Expected {}",
                                protocol_version, PROTOCOL_VERSION
                            ),
                        },
                    );
                    continue;
                }

                match detect_engine() {
                    Ok(engine) => {
                        let confinement = ConfinementMetadata {
                            engine: engine.name.clone(),
                            engine_version: engine.version.clone(),
                            network_isolated: true,
                            filesystem_isolated: true,
                            process_isolated: true,
                            ro_mounts: vec![],
                            rw_mounts: vec![],
                        };
                        send_msg(
                            &mut stdout,
                            &OutgoingMessage::HelloAck {
                                protocol_version: PROTOCOL_VERSION,
                                engine: engine.name,
                                engine_version: engine.version,
                                confinement,
                            },
                        );
                    }
                    Err(e) => {
                        send_msg(
                            &mut stdout,
                            &OutgoingMessage::Error {
                                request_id: None,
                                message: format!("Engine detection failed: {}", e),
                            },
                        );
                    }
                }
            }

            IncomingMessage::Cancel {
                request_id: _,
                signal: _,
            } => {
                supervisor.cancel();
            }

            IncomingMessage::Exec {
                request_id,
                task_id: _,
                attempt: _,
                authority_digest: _,
                argv,
                cwd,
                env,
                mounts,
                limits,
            } => {
                let (cmd, confinement) =
                    match build_bwrap_command(&mounts, &cwd, &env, &argv, limits.allow_network) {
                        Ok(res) => res,
                        Err(e) => {
                            send_msg(
                                &mut stdout,
                                &OutgoingMessage::Terminal {
                                    request_id,
                                    exit_code: None,
                                    signal: None,
                                    duration_ms: 0,
                                    confinement: ConfinementMetadata {
                                        engine: "unknown".to_string(),
                                        engine_version: "unknown".to_string(),
                                        network_isolated: false,
                                        filesystem_isolated: false,
                                        process_isolated: false,
                                        ro_mounts: vec![],
                                        rw_mounts: vec![],
                                    },
                                    output_truncated: false,
                                    error: Some(format!("Failed to configure container: {}", e)),
                                },
                            );
                            continue;
                        }
                    };

                let (tx, rx) = channel();
                let sup = supervisor.clone();
                sup.reset_cancel();

                let handle = thread::spawn(move || {
                    sup.execute(cmd, limits.timeout_ms, limits.max_output_bytes, tx);
                });

                // Read supervisor events while checking for concurrent stdin messages (e.g. cancel)
                'exec_loop: loop {
                    while let Ok(in_msg) = stdin_rx.try_recv() {
                        if let IncomingMessage::Cancel { .. } = in_msg {
                            supervisor.cancel();
                        }
                    }

                    match rx.recv_timeout(Duration::from_millis(10)) {
                        Ok(SupervisorEvent::Started { pid, timestamp }) => {
                            send_msg(
                                &mut stdout,
                                &OutgoingMessage::Started {
                                    request_id: request_id.clone(),
                                    pid,
                                    timestamp,
                                },
                            );
                        }
                        Ok(SupervisorEvent::Output { stream, chunk }) => {
                            send_msg(
                                &mut stdout,
                                &OutgoingMessage::Output {
                                    request_id: request_id.clone(),
                                    stream,
                                    chunk,
                                },
                            );
                        }
                        Ok(SupervisorEvent::Terminal(res)) => {
                            send_msg(
                                &mut stdout,
                                &OutgoingMessage::Terminal {
                                    request_id: request_id.clone(),
                                    exit_code: res.exit_code,
                                    signal: res.signal,
                                    duration_ms: res.duration_ms,
                                    confinement: confinement.clone(),
                                    output_truncated: res.output_truncated,
                                    error: res.error,
                                },
                            );
                            break 'exec_loop;
                        }
                        Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                        Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                            break 'exec_loop;
                        }
                    }
                }

                let _ = handle.join();
            }
        }
    }
}

fn send_msg(stdout: &mut io::Stdout, msg: &OutgoingMessage) {
    if let Ok(serialized) = serde_json::to_string(msg) {
        let _ = writeln!(stdout, "{}", serialized);
        let _ = stdout.flush();
    }
}

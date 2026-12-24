use std::io::Read;
use std::os::unix::process::CommandExt;
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::Sender;
use std::thread;
use std::time::{Duration, Instant};

pub struct RunResult {
    pub exit_code: Option<i32>,
    pub signal: Option<String>,
    pub duration_ms: u64,
    pub output_truncated: bool,
    pub error: Option<String>,
}

pub enum SupervisorEvent {
    Started { pid: u32, timestamp: String },
    Output { stream: String, chunk: String },
    Terminal(RunResult),
}

pub struct Supervisor {
    cancel_flag: Arc<AtomicBool>,
}

impl Supervisor {
    pub fn new() -> Self {
        Self {
            cancel_flag: Arc::new(AtomicBool::new(false)),
        }
    }

    pub fn cancel(&self) {
        self.cancel_flag.store(true, Ordering::SeqCst);
    }

    pub fn reset_cancel(&self) {
        self.cancel_flag.store(false, Ordering::SeqCst);
    }

    pub fn execute(
        &self,
        mut cmd: Command,
        timeout_ms: u64,
        max_output_bytes: usize,
        tx: Sender<SupervisorEvent>,
    ) {
        let start_time = Instant::now();

        // Put child in its own process group
        unsafe {
            cmd.pre_exec(|| {
                libc::setpgid(0, 0);
                Ok(())
            });
        }

        cmd.stdout(Stdio::piped());
        cmd.stderr(Stdio::piped());

        let mut child: Child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                let _ = tx.send(SupervisorEvent::Terminal(RunResult {
                    exit_code: None,
                    signal: None,
                    duration_ms: start_time.elapsed().as_millis() as u64,
                    output_truncated: false,
                    error: Some(format!("Failed to spawn child process: {}", e)),
                }));
                return;
            }
        };

        let pid = child.id();
        let timestamp = chrono_fallback();
        let _ = tx.send(SupervisorEvent::Started { pid, timestamp });

        let stdout = child.stdout.take();
        let stderr = child.stderr.take();

        let output_truncated = Arc::new(AtomicBool::new(false));
        let total_bytes = Arc::new(std::sync::atomic::AtomicUsize::new(0));

        // Reader thread for stdout
        let tx_out = tx.clone();
        let trunc_out = output_truncated.clone();
        let bytes_out = total_bytes.clone();
        let handle_out = thread::spawn(move || {
            if let Some(mut stream) = stdout {
                let mut buf = [0u8; 4096];
                loop {
                    match stream.read(&mut buf) {
                        Ok(0) => break,
                        Ok(n) => {
                            let curr = bytes_out.fetch_add(n, Ordering::SeqCst);
                            if curr + n <= max_output_bytes {
                                let chunk = String::from_utf8_lossy(&buf[..n]).to_string();
                                let _ = tx_out.send(SupervisorEvent::Output {
                                    stream: "stdout".to_string(),
                                    chunk,
                                });
                            } else {
                                trunc_out.store(true, Ordering::SeqCst);
                            }
                        }
                        Err(_) => break,
                    }
                }
            }
        });

        // Reader thread for stderr
        let tx_err = tx.clone();
        let trunc_err = output_truncated.clone();
        let bytes_err = total_bytes.clone();
        let handle_err = thread::spawn(move || {
            if let Some(mut stream) = stderr {
                let mut buf = [0u8; 4096];
                loop {
                    match stream.read(&mut buf) {
                        Ok(0) => break,
                        Ok(n) => {
                            let curr = bytes_err.fetch_add(n, Ordering::SeqCst);
                            if curr + n <= max_output_bytes {
                                let chunk = String::from_utf8_lossy(&buf[..n]).to_string();
                                let _ = tx_err.send(SupervisorEvent::Output {
                                    stream: "stderr".to_string(),
                                    chunk,
                                });
                            } else {
                                trunc_err.store(true, Ordering::SeqCst);
                            }
                        }
                        Err(_) => break,
                    }
                }
            }
        });

        // Watchdog loop
        let timeout_duration = Duration::from_millis(timeout_ms);
        let mut exit_code = None;
        let mut signal_name = None;
        let mut timed_out = false;
        let mut was_cancelled = false;

        loop {
            // Check cancellation
            if self.cancel_flag.load(Ordering::SeqCst) {
                was_cancelled = true;
                kill_pgid(pid as i32, libc::SIGTERM);
                thread::sleep(Duration::from_millis(50));
                kill_pgid(pid as i32, libc::SIGKILL);
                signal_name = Some("SIGKILL".to_string());
                break;
            }

            // Check timeout
            if start_time.elapsed() >= timeout_duration {
                timed_out = true;
                kill_pgid(pid as i32, libc::SIGTERM);
                thread::sleep(Duration::from_millis(50));
                kill_pgid(pid as i32, libc::SIGKILL);
                signal_name = Some("SIGKILL".to_string());
                break;
            }

            // Check if child exited
            match child.try_wait() {
                Ok(Some(status)) => {
                    exit_code = status.code();
                    break;
                }
                Ok(None) => {
                    thread::sleep(Duration::from_millis(20));
                }
                Err(e) => {
                    eprintln!("Error waiting on child: {}", e);
                    break;
                }
            }
        }

        let _ = handle_out.join();
        let _ = handle_err.join();

        let duration_ms = start_time.elapsed().as_millis() as u64;

        let err_msg = if was_cancelled {
            Some("Job cancelled by supervisor".to_string())
        } else if timed_out {
            Some(format!("Job timed out after {}ms", timeout_ms))
        } else {
            None
        };

        let _ = tx.send(SupervisorEvent::Terminal(RunResult {
            exit_code,
            signal: signal_name,
            duration_ms,
            output_truncated: output_truncated.load(Ordering::SeqCst),
            error: err_msg,
        }));
    }
}

fn kill_pgid(pid: i32, sig: i32) {
    unsafe {
        libc::kill(-pid, sig);
    }
}

fn chrono_fallback() -> String {
    use std::time::SystemTime;
    let now = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .unwrap_or_default();
    format!("{}.{}", now.as_secs(), now.subsec_millis())
}

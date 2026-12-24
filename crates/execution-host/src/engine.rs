use crate::protocol::{ConfinementMetadata, MountMode, MountSpec};
use std::path::Path;
use std::process::Command;

#[derive(Debug, Clone)]
pub struct EngineInfo {
    pub name: String,
    pub version: String,
    pub path: String,
}

pub fn detect_engine() -> Result<EngineInfo, String> {
    if let Ok(output) = Command::new("bwrap").arg("--version").output()
        && output.status.success()
    {
        let ver_str = String::from_utf8_lossy(&output.stdout);
        let version = ver_str
            .trim()
            .strip_prefix("bubblewrap ")
            .unwrap_or(ver_str.trim())
            .to_string();
        return Ok(EngineInfo {
            name: "bwrap".to_string(),
            version,
            path: "/usr/bin/bwrap".to_string(),
        });
    }
    Err("No supported unprivileged isolation engine found (checked bwrap)".to_string())
}

pub fn build_bwrap_command(
    mounts: &[MountSpec],
    cwd: &str,
    env: &std::collections::HashMap<String, String>,
    argv: &[String],
    allow_network: bool,
) -> Result<(Command, ConfinementMetadata), String> {
    if argv.is_empty() {
        return Err("argv cannot be empty".to_string());
    }

    let engine = detect_engine()?;
    let mut cmd = Command::new(&engine.path);

    // Standard minimal distribution mounts (read-only)
    if Path::new("/usr").exists() {
        cmd.arg("--ro-bind").arg("/usr").arg("/usr");
    }
    if Path::new("/lib").exists() {
        cmd.arg("--symlink").arg("usr/lib").arg("/lib");
    }
    if Path::new("/lib64").exists() {
        cmd.arg("--symlink").arg("usr/lib64").arg("/lib64");
    }
    if Path::new("/bin").exists() {
        cmd.arg("--symlink").arg("usr/bin").arg("/bin");
    }
    if Path::new("/etc").exists() {
        cmd.arg("--ro-bind").arg("/etc").arg("/etc");
    }

    cmd.arg("--proc").arg("/proc");
    cmd.arg("--dev").arg("/dev");

    // Confinement flags
    if !allow_network {
        cmd.arg("--unshare-net");
    }
    cmd.arg("--unshare-pid");
    cmd.arg("--die-with-parent");
    cmd.arg("--new-session");

    let mut ro_mounts = Vec::new();
    let mut rw_mounts = Vec::new();

    // User-specified mounts
    for m in mounts {
        if !Path::new(&m.host_path).exists() {
            return Err(format!("Host path does not exist: {}", m.host_path));
        }
        match m.mode {
            MountMode::Ro => {
                cmd.arg("--ro-bind").arg(&m.host_path).arg(&m.guest_path);
                ro_mounts.push(m.guest_path.clone());
            }
            MountMode::Rw => {
                cmd.arg("--bind").arg(&m.host_path).arg(&m.guest_path);
                rw_mounts.push(m.guest_path.clone());
            }
        }
    }

    // Clear environment and pass explicit allowlisted vars
    cmd.env_clear();
    for (k, v) in env {
        cmd.env(k, v);
    }
    // Provide default minimal PATH if not supplied
    if !env.contains_key("PATH") {
        cmd.env("PATH", "/usr/bin:/bin");
    }

    cmd.arg("--chdir").arg(cwd);

    // Append child command
    cmd.arg("--");
    for arg in argv {
        cmd.arg(arg);
    }

    let confinement = ConfinementMetadata {
        engine: engine.name,
        engine_version: engine.version,
        network_isolated: !allow_network,
        filesystem_isolated: true,
        process_isolated: true,
        ro_mounts,
        rw_mounts,
    };

    Ok((cmd, confinement))
}

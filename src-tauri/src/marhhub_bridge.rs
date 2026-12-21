use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;
use sysinfo::{Pid, System};
use walkdir::WalkDir;
use winreg::enums::*;
use winreg::RegKey;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MarhHubProvenanceInfo {
    pub id: String,
    pub project_space_id: String,
    pub project_name: String,
    pub message_id: String,
    pub provider: String,
    pub kind: String,
    pub sender_name: String,
    pub sender_address: String,
    pub sender_org: String,
    pub subject: String,
    pub message_received_at: String,
    pub original_file_name: String,
    pub saved_file_path: String,
    pub saved_folder_path: String,
    pub review_memo: String,
    pub ingested_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MarhHubProjectSpace {
    pub id: String,
    pub name: String,
    pub code: String,
    pub mhzipy_root_folder: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MarhHubBridgeCommand {
    pub action: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attachments: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subject: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub folder_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub suggested_name: Option<String>,
}

/// Register MHFiles's current executable path in HKCU\Software\MarhSoft\MHFiles
/// (and legacy HKCU\Software\MarhSoft\MHZipy) so MarhHub can reliably locate MHFiles
/// in both dev and installed environments.
pub fn register_mhzipy_registry_info() {
    let Ok(exe_path) = std::env::current_exe() else {
        return;
    };
    let exe_str = exe_path.to_string_lossy().to_string();
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    if let Ok((key, _)) = hkcu.create_subkey(r"Software\MarhSoft\MHFiles") {
        let _ = key.set_value("ExePath", &exe_str);
    }
    if let Ok((key, _)) = hkcu.create_subkey(r"Software\MarhSoft\MHZipy") {
        let _ = key.set_value("ExePath", &exe_str);
    }
}

pub fn find_marhhub_executable() -> Option<PathBuf> {
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    if let Ok(key) = hkcu.open_subkey(r"Software\MarhSoft\MarhHub") {
        if let Ok(reg_path) = key.get_value::<String, _>("ExePath") {
            let p = PathBuf::from(reg_path.trim());
            if p.exists() {
                return Some(p);
            }
        }
    }

    let mut candidates: Vec<PathBuf> = vec![
        PathBuf::from(r"C:\START\09_ProgDrill\Tauri\MarhHub\src-tauri\target\release\marhhub.exe"),
        PathBuf::from(r"C:\START\09_ProgDrill\Tauri\MarhHub\src-tauri\target\debug\marhhub.exe"),
        PathBuf::from(r"C:\Program Files\MarhHub\marhhub.exe"),
    ];
    if let Ok(local_app) = std::env::var("LOCALAPPDATA") {
        candidates.push(PathBuf::from(&local_app).join(r"Programs\MarhHub\marhhub.exe"));
        candidates.push(PathBuf::from(&local_app).join(r"MarhHub\marhhub.exe"));
    }
    candidates.into_iter().find(|p| p.exists())
}

pub fn find_marhhub_collab_db() -> Option<PathBuf> {
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    if let Ok(key) = hkcu.open_subkey(r"Software\MarhSoft\MarhHub") {
        if let Ok(reg_path) = key.get_value::<String, _>("CollabDbPath") {
            let p = PathBuf::from(reg_path.trim());
            if p.exists() {
                return Some(p);
            }
        }
    }

    // Check MarhHub's storage_config.json in %APPDATA%\Marhsoft.MarhHub
    if let Ok(app_data) = std::env::var("APPDATA") {
        let cfg_dir = PathBuf::from(&app_data).join("Marhsoft.MarhHub");
        let cfg_file = cfg_dir.join("storage_config.json");
        if let Ok(raw) = fs::read_to_string(&cfg_file) {
            if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
                if let Some(custom_dir) = val.get("dataDir").and_then(|v| v.as_str()) {
                    let p = PathBuf::from(custom_dir.trim()).join("collab.db");
                    if p.exists() {
                        return Some(p);
                    }
                }
            }
        }
        let default_db = cfg_dir.join("collab.db");
        if default_db.exists() {
            return Some(default_db);
        }
    }

    if let Ok(local_app) = std::env::var("LOCALAPPDATA") {
        let p = PathBuf::from(&local_app)
            .join("Marhsoft.MarhHub")
            .join("collab.db");
        if p.exists() {
            return Some(p);
        }
    }

    None
}

fn marhhub_bridge_root_dir() -> Result<PathBuf, String> {
    let base = std::env::var("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|_| std::env::temp_dir());
    let dir = base.join("MarhSoft").join("bridge");
    fs::create_dir_all(&dir).map_err(|e| format!("Failed to create bridge dir: {e}"))?;
    Ok(dir)
}

fn marhhub_commands_dir() -> Result<PathBuf, String> {
    let dir = marhhub_bridge_root_dir()?.join("marhhub_commands");
    fs::create_dir_all(&dir).map_err(|e| format!("Failed to create bridge commands dir: {e}"))?;
    Ok(dir)
}

fn is_marhhub_running() -> bool {
    let mut sys = System::new();
    sys.refresh_processes();

    // 1. Check PID file first
    if let Ok(root) = marhhub_bridge_root_dir() {
        let pid_file = root.join("marhhub.pid");
        if let Ok(raw) = fs::read_to_string(&pid_file) {
            if let Ok(pid_num) = raw.trim().parse::<usize>() {
                if let Some(proc) = sys.process(Pid::from(pid_num)) {
                    let name = proc.name().to_ascii_lowercase();
                    if name.contains("marhhub") {
                        return true;
                    }
                }
            }
        }
    }

    // 2. Fallback: scan running process names
    sys.processes().values().any(|p| {
        let n = p.name().to_ascii_lowercase();
        n == "marhhub.exe" || n == "marhhub"
    })
}

fn dispatch_marhhub_command(cmd: MarhHubBridgeCommand) -> Result<String, String> {
    let cmd_dir = marhhub_commands_dir()?;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp_path = cmd_dir.join(format!("cmd_{stamp}.tmp"));
    let final_path = cmd_dir.join(format!("cmd_{stamp}.json"));

    let json = serde_json::to_string_pretty(&cmd)
        .map_err(|e| format!("Failed to serialize bridge command: {e}"))?;
    fs::write(&tmp_path, json.as_bytes())
        .map_err(|e| format!("Failed to write bridge command: {e}"))?;
    fs::rename(&tmp_path, &final_path)
        .map_err(|e| format!("Failed to commit bridge command: {e}"))?;

    if !is_marhhub_running() {
        if let Some(exe) = find_marhhub_executable() {
            Command::new(&exe)
                .spawn()
                .map_err(|e| format!("Failed to launch MarhHub ({}): {e}", exe.display()))?;
            return Ok(format!("Launched MarhHub for action '{}'", cmd.action));
        } else {
            return Err("MarhHub executable not found. Please run MarhHub at least once.".to_string());
        }
    }

    Ok(format!("Dispatched '{}' to running MarhHub", cmd.action))
}

fn normalize_win_path_key(path: &str) -> String {
    path.trim()
        .replace('/', "\\")
        .trim_end_matches('\\')
        .to_ascii_lowercase()
}

fn sanitize_archive_stem(name: &str) -> String {
    let cleaned: String = name
        .trim()
        .chars()
        .map(|c| {
            if matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') {
                '_'
            } else {
                c
            }
        })
        .collect();
    let trimmed = cleaned.trim_end_matches(".zip").trim_end_matches(".ZIP").trim();
    if trimmed.is_empty() {
        "MHFiles_Package".to_string()
    } else {
        trimmed.to_string()
    }
}

fn create_package_zip(
    paths: &[String],
    archive_name: &str,
    password: Option<&str>,
) -> Result<PathBuf, String> {
    let outbox_dir = std::env::temp_dir().join("MHFiles_MarhHub_Outbox");
    fs::create_dir_all(&outbox_dir).map_err(|e| format!("Failed to create outbox dir: {e}"))?;

    let stem = sanitize_archive_stem(archive_name);
    let stamp = chrono::Local::now().format("%Y%m%d_%H%M%S");
    let zip_path = outbox_dir.join(format!("{stem}_{stamp}.zip"));

    let file = File::create(&zip_path)
        .map_err(|e| format!("Failed to create archive '{}': {e}", zip_path.display()))?;
    let mut zip_writer = ZipWriter::new(file);

    let clean_pw = password.map(|s| s.trim()).filter(|s| !s.is_empty());
    let make_options = || {
        let mut opts = SimpleFileOptions::default()
            .compression_method(CompressionMethod::Deflated)
            .unix_permissions(0o644);
        if let Some(pw) = clean_pw {
            opts = opts.with_aes_encryption(zip::AesMode::Aes256, pw);
        }
        opts
    };

    for raw_path in paths {
        let src = Path::new(raw_path);
        if !src.exists() {
            continue;
        }
        if src.is_file() {
            let file_name = src
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("file");
            zip_writer
                .start_file(file_name, make_options())
                .map_err(|e| format!("ZIP start_file error: {e}"))?;
            let mut f = File::open(src).map_err(|e| format!("Failed to read '{}': {e}", raw_path))?;
            std::io::copy(&mut f, &mut zip_writer)
                .map_err(|e| format!("Failed to write '{}' into ZIP: {e}", raw_path))?;
        } else if src.is_dir() {
            let root_name = src
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("folder");
            for entry in WalkDir::new(src).into_iter().filter_map(|e| e.ok()) {
                let entry_path = entry.path();
                let rel = match entry_path.strip_prefix(src) {
                    Ok(r) => r,
                    Err(_) => continue,
                };
                if rel.as_os_str().is_empty() {
                    continue;
                }
                let archive_entry_name = format!(
                    "{}/{}",
                    root_name,
                    rel.to_string_lossy().replace('\\', "/")
                );
                if entry_path.is_dir() {
                    let dir_name = if archive_entry_name.ends_with('/') {
                        archive_entry_name
                    } else {
                        format!("{archive_entry_name}/")
                    };
                    let _ = zip_writer.add_directory(dir_name, make_options());
                } else if entry_path.is_file() {
                    zip_writer
                        .start_file(archive_entry_name, make_options())
                        .map_err(|e| format!("ZIP start_file error: {e}"))?;
                    let mut f = File::open(entry_path)
                        .map_err(|e| format!("Failed to read '{}': {e}", entry_path.display()))?;
                    std::io::copy(&mut f, &mut zip_writer)
                        .map_err(|e| format!("Failed to write '{}' into ZIP: {e}", entry_path.display()))?;
                }
            }
        }
    }

    let mut finished_file = zip_writer
        .finish()
        .map_err(|e| format!("Failed to finalize ZIP: {e}"))?;
    let _ = finished_file.flush();

    Ok(zip_path)
}

#[tauri::command]
pub fn marhhub_is_available() -> bool {
    find_marhhub_executable().is_some() || find_marhhub_collab_db().is_some()
}

#[tauri::command]
pub async fn marhhub_send_mail(
    paths: Vec<String>,
    subject: Option<String>,
    body: Option<String>,
) -> Result<String, String> {
    if paths.is_empty() {
        return Err("No files selected to send.".to_string());
    }

    tauri::async_runtime::spawn_blocking(move || {
        let mut final_attachments: Vec<String> = Vec::new();
        let mut dirs_to_zip: Vec<String> = Vec::new();

        for p in &paths {
            let path_obj = Path::new(p);
            if path_obj.is_dir() {
                dirs_to_zip.push(p.clone());
            } else if path_obj.is_file() {
                final_attachments.push(p.clone());
            }
        }

        if !dirs_to_zip.is_empty() {
            let stem = if dirs_to_zip.len() == 1 {
                Path::new(&dirs_to_zip[0])
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("Folder")
                    .to_string()
            } else {
                "Selected_Folders".to_string()
            };
            let zipped = create_package_zip(&dirs_to_zip, &stem, None)?;
            final_attachments.push(zipped.to_string_lossy().to_string());
        }

        if final_attachments.is_empty() {
            return Err("No valid files found to attach.".to_string());
        }

        dispatch_marhhub_command(MarhHubBridgeCommand {
            action: "compose".to_string(),
            attachments: Some(final_attachments),
            subject,
            body,
            message_id: None,
            folder_path: None,
            suggested_name: None,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn marhhub_safe_package_and_send(
    paths: Vec<String>,
    archive_name: String,
    password: Option<String>,
    subject: Option<String>,
) -> Result<String, String> {
    if paths.is_empty() {
        return Err("No files selected to package.".to_string());
    }

    tauri::async_runtime::spawn_blocking(move || {
        let zip_path = create_package_zip(&paths, &archive_name, password.as_deref())?;
        let zip_str = zip_path.to_string_lossy().to_string();
        let has_pw = password.as_deref().map(|s| !s.trim().is_empty()).unwrap_or(false);
        let default_subject = subject.or_else(|| {
            Some(format!(
                "[Shared Package] {}",
                zip_path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("Archive.zip")
            ))
        });
        let body_hint = if has_pw {
            Some("Attached is an AES-256 encrypted ZIP package created by MHFiles.\nPlease request the password through a separate channel.".to_string())
        } else {
            None
        };

        dispatch_marhhub_command(MarhHubBridgeCommand {
            action: "compose".to_string(),
            attachments: Some(vec![zip_str]),
            subject: default_subject,
            body: body_hint,
            message_id: None,
            folder_path: None,
            suggested_name: None,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn marhhub_open_message(message_id: String, subject: Option<String>) -> Result<String, String> {
    if message_id.trim().is_empty() {
        return Err("Missing message ID.".to_string());
    }
    dispatch_marhhub_command(MarhHubBridgeCommand {
        action: "open_message".to_string(),
        attachments: None,
        subject,
        body: None,
        message_id: Some(message_id),
        folder_path: None,
        suggested_name: None,
    })
}

#[tauri::command]
pub fn marhhub_register_project_folder(
    folder_path: String,
    suggested_name: Option<String>,
) -> Result<String, String> {
    if folder_path.trim().is_empty() {
        return Err("Missing folder path.".to_string());
    }
    dispatch_marhhub_command(MarhHubBridgeCommand {
        action: "register_project".to_string(),
        attachments: None,
        subject: None,
        body: None,
        message_id: None,
        folder_path: Some(folder_path),
        suggested_name,
    })
}

fn open_marhhub_readonly_conn() -> Option<Connection> {
    let db_path = find_marhhub_collab_db()?;
    Connection::open_with_flags(
        &db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .ok()
}

#[tauri::command]
pub fn marhhub_lookup_folder_provenance(
    folder_path: String,
) -> Result<HashMap<String, MarhHubProvenanceInfo>, String> {
    let mut map = HashMap::new();
    let Some(conn) = open_marhhub_readonly_conn() else {
        return Ok(map);
    };

    let norm_folder = normalize_win_path_key(&folder_path);
    if norm_folder.is_empty() {
        return Ok(map);
    }

    let mut stmt = match conn.prepare(
        "SELECT id, project_space_id, project_name, message_id, provider, kind,
                sender_name, sender_address, sender_org, subject, message_received_at,
                original_file_name, saved_file_path, saved_folder_path, review_memo, ingested_at
         FROM file_intake_records
         WHERE deleted_at IS NULL
         ORDER BY ingested_at DESC",
    ) {
        Ok(s) => s,
        Err(_) => return Ok(map),
    };

    let rows = match stmt.query_map([], |row| {
        Ok(MarhHubProvenanceInfo {
            id: row.get(0)?,
            project_space_id: row.get(1)?,
            project_name: row.get(2)?,
            message_id: row.get(3)?,
            provider: row.get(4)?,
            kind: row.get(5)?,
            sender_name: row.get(6)?,
            sender_address: row.get(7)?,
            sender_org: row.get(8)?,
            subject: row.get(9)?,
            message_received_at: row.get(10)?,
            original_file_name: row.get(11)?,
            saved_file_path: row.get(12)?,
            saved_folder_path: row.get(13)?,
            review_memo: row.get(14)?,
            ingested_at: row.get(15)?,
        })
    }) {
        Ok(r) => r,
        Err(_) => return Ok(map),
    };

    for item in rows.flatten() {
        let saved_folder_norm = normalize_win_path_key(&item.saved_folder_path);
        let saved_file_norm = normalize_win_path_key(&item.saved_file_path);
        if saved_folder_norm == norm_folder || saved_file_norm.starts_with(&format!("{norm_folder}\\")) {
            map.entry(saved_file_norm).or_insert(item);
        }
    }

    Ok(map)
}

#[tauri::command]
pub fn marhhub_list_project_spaces() -> Result<Vec<MarhHubProjectSpace>, String> {
    let Some(conn) = open_marhhub_readonly_conn() else {
        return Ok(Vec::new());
    };

    let mut stmt = match conn.prepare(
        "SELECT id, name, code, mhzipy_root_folder
         FROM project_spaces
         WHERE deleted_at IS NULL AND TRIM(mhzipy_root_folder) != ''
         ORDER BY name COLLATE NOCASE ASC",
    ) {
        Ok(s) => s,
        Err(_) => return Ok(Vec::new()),
    };

    let rows = match stmt.query_map([], |row| {
        Ok(MarhHubProjectSpace {
            id: row.get(0)?,
            name: row.get(1)?,
            code: row.get(2)?,
            mhzipy_root_folder: row.get(3)?,
        })
    }) {
        Ok(r) => r,
        Err(_) => return Ok(Vec::new()),
    };

    Ok(rows.flatten().collect())
}

use chrono::Local;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use tauri::Manager;

const DEFAULT_MAX_FILE_MB: u64 = 2;

#[derive(Debug, Clone)]
pub struct ActivityLogConfig {
    pub enabled: bool,
    pub log_dir: PathBuf,
    pub max_file_bytes: u64,
}

static LOG_CONFIG: OnceLock<Mutex<ActivityLogConfig>> = OnceLock::new();
static LOG_WRITE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn default_log_dir(app: &tauri::AppHandle) -> PathBuf {
    app.path()
        .app_config_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("MHFiles"))
        .join("logs")
}

fn config_lock() -> &'static Mutex<ActivityLogConfig> {
    LOG_CONFIG.get_or_init(|| {
        Mutex::new(ActivityLogConfig {
            enabled: true,
            log_dir: std::env::temp_dir().join("MHFiles").join("logs"),
            max_file_bytes: DEFAULT_MAX_FILE_MB * 1024 * 1024,
        })
    })
}

fn write_lock() -> &'static Mutex<()> {
    LOG_WRITE_LOCK.get_or_init(|| Mutex::new(()))
}

/// Initialize activity log settings on app startup by reading `config.json`.
pub fn init_from_app(app: &tauri::AppHandle) {
    let fallback_dir = default_log_dir(app);
    let mut enabled = true;
    let mut log_dir = fallback_dir.clone();
    let mut max_mb = DEFAULT_MAX_FILE_MB;

    if let Ok(cfg_dir) = app.path().app_config_dir() {
        let cfg_path = cfg_dir.join("config.json");
        if let Ok(raw) = fs::read_to_string(&cfg_path) {
            if let Ok(json) = serde_json::from_str::<serde_json::Value>(&raw) {
                if let Some(v) = json.get("activityLogEnabled").and_then(|v| v.as_bool()) {
                    enabled = v;
                }
                if let Some(s) = json.get("activityLogDir").and_then(|v| v.as_str()) {
                    let trimmed = s.trim();
                    if !trimmed.is_empty() {
                        log_dir = PathBuf::from(trimmed);
                    }
                }
                if let Some(mb) = json.get("activityLogMaxSizeMb").and_then(|v| v.as_u64()) {
                    if (1..=100).contains(&mb) {
                        max_mb = mb;
                    }
                }
            }
        }
    }

    if let Ok(mut guard) = config_lock().lock() {
        guard.enabled = enabled;
        guard.log_dir = log_dir;
        guard.max_file_bytes = max_mb * 1024 * 1024;
    }
}

/// Resolve the active `.log` file for today, splitting into `_001`, `_002`, ... when size exceeds `max_bytes`.
fn resolve_active_log_file(dir: &Path, max_bytes: u64) -> PathBuf {
    let date_str = Local::now().format("%Y-%m-%d").to_string();
    let base = dir.join(format!("mhfiles_{}.log", date_str));
    let is_under_limit = |p: &Path| -> bool {
        match fs::metadata(p) {
            Ok(meta) => meta.len() < max_bytes,
            Err(_) => true,
        }
    };

    if is_under_limit(&base) {
        return base;
    }

    for idx in 1..=9999u32 {
        let candidate = dir.join(format!("mhfiles_{}_{:03}.log", date_str, idx));
        if is_under_limit(&candidate) {
            return candidate;
        }
    }

    dir.join(format!("mhfiles_{}_overflow.log", date_str))
}

/// Append a single English activity log line to the active `.log` file.
pub fn log_event(action: &str, ok: bool, detail: &str) {
    let cfg = match config_lock().lock() {
        Ok(g) => g.clone(),
        Err(_) => return,
    };
    if !cfg.enabled {
        return;
    }

    let _guard = match write_lock().lock() {
        Ok(g) => g,
        Err(_) => return,
    };

    if fs::create_dir_all(&cfg.log_dir).is_err() {
        return;
    }

    let file_path = resolve_active_log_file(&cfg.log_dir, cfg.max_file_bytes);
    let ts = Local::now().format("%Y-%m-%d %H:%M:%S");
    let status = if ok { "OK" } else { "ERROR" };
    let clean_detail = detail.replace(['\r', '\n'], " ");
    let line = format!("[{}] [{}] {} | {}\n", ts, action, status, clean_detail);

    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(&file_path) {
        let _ = file.write_all(line.as_bytes());
    }
}

/// Format a list of paths concisely for a single log line (shows up to 10 paths + remaining count).
pub fn format_paths_summary(paths: &[String]) -> String {
    const MAX_LISTED: usize = 10;
    if paths.is_empty() {
        return "[]".to_string();
    }
    let shown: Vec<String> = paths
        .iter()
        .take(MAX_LISTED)
        .map(|p| format!("\"{}\"", p))
        .collect();
    if paths.len() > MAX_LISTED {
        format!("[{}, ... (+{} more)]", shown.join(", "), paths.len() - MAX_LISTED)
    } else {
        format!("[{}]", shown.join(", "))
    }
}

#[tauri::command]
pub fn write_activity_log(action: String, ok: bool, detail: String) {
    log_event(&action, ok, &detail);
}

#[tauri::command]
pub fn get_default_activity_log_dir(app: tauri::AppHandle) -> Result<String, String> {
    let dir = default_log_dir(&app);
    Ok(dir.to_string_lossy().into_owned())
}

#[tauri::command]
pub fn set_activity_log_config(
    app: tauri::AppHandle,
    enabled: bool,
    log_dir: Option<String>,
    max_size_mb: Option<u64>,
) -> Result<String, String> {
    let resolved_dir = match log_dir.as_deref().map(str::trim) {
        Some(s) if !s.is_empty() => PathBuf::from(s),
        _ => default_log_dir(&app),
    };
    let clamped_mb = max_size_mb.unwrap_or(DEFAULT_MAX_FILE_MB).clamp(1, 100);

    if enabled {
        fs::create_dir_all(&resolved_dir)
            .map_err(|e| format!("Failed to create log directory: {}", e))?;
    }

    if let Ok(mut guard) = config_lock().lock() {
        guard.enabled = enabled;
        guard.log_dir = resolved_dir.clone();
        guard.max_file_bytes = clamped_mb * 1024 * 1024;
    }

    Ok(resolved_dir.to_string_lossy().into_owned())
}

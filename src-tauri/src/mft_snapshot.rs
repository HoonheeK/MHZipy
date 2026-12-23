use crate::mft::{MftDriveSnapshotDump, MftIndex, MftSnapshotEntry};
use chrono::Local;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{BufReader, BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Instant, UNIX_EPOCH};
use tauri::{AppHandle, Manager};
use walkdir::WalkDir;

const DRIVE_SNAP_MAGIC: [u8; 8] = *b"MHZSNA01";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MftSnapshotMeta {
    pub id: String,
    pub name: String,
    /// "search" | "drive"
    pub kind: String,
    pub created_at: String,
    pub entry_count: usize,
    #[serde(default)]
    pub query: String,
    #[serde(default)]
    pub folders: Vec<String>,
    #[serde(default)]
    pub drive_letter: String,
    pub file_name: String,
    pub file_size_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchSnapshotItem {
    pub path: String,
    pub is_dir: bool,
    pub size: u64,
    pub modified: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffChangeItem {
    /// "added" | "removed" | "renamed" | "modified"
    pub kind: String,
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub old_path: Option<String>,
    pub is_dir: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub old_size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub new_size: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffFolderSummary {
    pub folder: String,
    pub added: usize,
    pub removed: usize,
    pub renamed: usize,
    pub modified: usize,
    pub total: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MftDiffReport {
    pub snapshot_id: String,
    pub snapshot_name: String,
    pub snapshot_kind: String,
    pub snapshot_created_at: String,
    pub compared_at: String,
    pub added_count: usize,
    pub removed_count: usize,
    pub renamed_count: usize,
    pub modified_count: usize,
    pub filtered_noise_count: usize,
    pub truncated: bool,
    pub elapsed_ms: u64,
    pub folder_summaries: Vec<DiffFolderSummary>,
    pub items: Vec<DiffChangeItem>,
}

fn snapshots_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("Failed to get app config dir: {}", e))?
        .join("mft_snapshots");
    if !dir.exists() {
        fs::create_dir_all(&dir)
            .map_err(|e| format!("Failed to create mft_snapshots dir: {}", e))?;
    }
    Ok(dir)
}

fn load_index_list(dir: &Path) -> Vec<MftSnapshotMeta> {
    let idx_path = dir.join("snapshots_index.json");
    if let Ok(raw) = fs::read_to_string(&idx_path) {
        if let Ok(list) = serde_json::from_str::<Vec<MftSnapshotMeta>>(&raw) {
            return list;
        }
    }
    Vec::new()
}

fn save_index_list(dir: &Path, list: &[MftSnapshotMeta]) -> Result<(), String> {
    let idx_path = dir.join("snapshots_index.json");
    let json = serde_json::to_string_pretty(list)
        .map_err(|e| format!("Failed to serialize snapshot index: {}", e))?;
    fs::write(&idx_path, json).map_err(|e| format!("Failed to write snapshot index: {}", e))
}

fn normalize_exclude_patterns(patterns: &[String]) -> Vec<String> {
    patterns
        .iter()
        .map(|p| p.trim().replace('/', "\\").to_lowercase())
        .filter(|p| !p.is_empty())
        .collect()
}

#[inline]
fn is_noise_path(path: &str, excludes_lower: &[String]) -> bool {
    if excludes_lower.is_empty() {
        return false;
    }
    let lower = path.to_lowercase();
    excludes_lower.iter().any(|ex| lower.contains(ex))
}

fn parent_folder_of(path: &str) -> String {
    match path.rfind(['\\', '/']) {
        Some(idx) if idx > 2 => path[..idx].to_string(),
        Some(idx) => path[..=idx].to_string(),
        None => path.to_string(),
    }
}

fn build_folder_summaries(items: &[DiffChangeItem]) -> Vec<DiffFolderSummary> {
    let mut map: HashMap<String, DiffFolderSummary> = HashMap::new();
    for item in items {
        let folder = parent_folder_of(&item.path);
        let entry = map.entry(folder.clone()).or_insert_with(|| DiffFolderSummary {
            folder,
            added: 0,
            removed: 0,
            renamed: 0,
            modified: 0,
            total: 0,
        });
        match item.kind.as_str() {
            "added" => entry.added += 1,
            "removed" => entry.removed += 1,
            "renamed" => entry.renamed += 1,
            "modified" => entry.modified += 1,
            _ => {}
        }
        entry.total += 1;
    }
    let mut list: Vec<DiffFolderSummary> = map.into_values().collect();
    list.sort_by(|a, b| b.total.cmp(&a.total).then_with(|| a.folder.cmp(&b.folder)));
    list.truncate(80);
    list
}

fn write_drive_snapshot_bin(path: &Path, dump: &MftDriveSnapshotDump) -> Result<u64, String> {
    let f = File::create(path).map_err(|e| format!("Failed to create snapshot file: {}", e))?;
    let mut w = BufWriter::with_capacity(1024 * 1024, f);
    let dl_bytes = dump.drive_letter.as_bytes();
    let dl_len = dl_bytes.len().min(16) as u8;

    w.write_all(&DRIVE_SNAP_MAGIC)
        .and_then(|_| w.write_all(&[dl_len]))
        .and_then(|_| w.write_all(&dl_bytes[..dl_len as usize]))
        .and_then(|_| w.write_all(&(dump.entries.len() as u64).to_le_bytes()))
        .and_then(|_| w.write_all(&(dump.names_buf.len() as u64).to_le_bytes()))
        .map_err(|e| format!("Failed to write snapshot header: {}", e))?;

    for e in &dump.entries {
        w.write_all(&e.frn.to_le_bytes())
            .and_then(|_| w.write_all(&e.parent_frn.to_le_bytes()))
            .and_then(|_| w.write_all(&e.name_offset.to_le_bytes()))
            .and_then(|_| w.write_all(&e.name_len.to_le_bytes()))
            .and_then(|_| w.write_all(&[if e.is_dir { 1u8 } else { 0u8 }]))
            .map_err(|e| format!("Failed to write snapshot entry: {}", e))?;
    }
    w.write_all(&dump.names_buf)
        .map_err(|e| format!("Failed to write snapshot names: {}", e))?;
    w.flush()
        .map_err(|e| format!("Failed to flush snapshot: {}", e))?;
    drop(w);
    Ok(fs::metadata(path).map(|m| m.len()).unwrap_or(0))
}

fn read_drive_snapshot_bin(path: &Path) -> Result<MftDriveSnapshotDump, String> {
    let f = File::open(path).map_err(|e| format!("Failed to open snapshot file: {}", e))?;
    let mut r = BufReader::with_capacity(1024 * 1024, f);

    let mut magic = [0u8; 8];
    r.read_exact(&mut magic)
        .map_err(|e| format!("Failed to read snapshot magic: {}", e))?;
    if magic != DRIVE_SNAP_MAGIC {
        return Err("Invalid MFT drive snapshot format".to_string());
    }

    let mut dl_len_buf = [0u8; 1];
    r.read_exact(&mut dl_len_buf)
        .map_err(|e| format!("Failed to read drive letter len: {}", e))?;
    let mut dl_bytes = vec![0u8; dl_len_buf[0] as usize];
    r.read_exact(&mut dl_bytes)
        .map_err(|e| format!("Failed to read drive letter: {}", e))?;
    let drive_letter = String::from_utf8_lossy(&dl_bytes).into_owned();

    let mut hdr = [0u8; 16];
    r.read_exact(&mut hdr)
        .map_err(|e| format!("Failed to read snapshot counts: {}", e))?;
    let entry_count = u64::from_le_bytes(hdr[0..8].try_into().unwrap()) as usize;
    let names_len = u64::from_le_bytes(hdr[8..16].try_into().unwrap()) as usize;

    let mut entries = Vec::with_capacity(entry_count);
    let mut rec = [0u8; 23];
    for _ in 0..entry_count {
        r.read_exact(&mut rec)
            .map_err(|e| format!("Failed to read snapshot entry: {}", e))?;
        entries.push(MftSnapshotEntry {
            frn: u64::from_le_bytes(rec[0..8].try_into().unwrap()),
            parent_frn: u64::from_le_bytes(rec[8..16].try_into().unwrap()),
            name_offset: u32::from_le_bytes(rec[16..20].try_into().unwrap()),
            name_len: u16::from_le_bytes(rec[20..22].try_into().unwrap()),
            is_dir: rec[22] != 0,
        });
    }

    let mut names_buf = vec![0u8; names_len];
    r.read_exact(&mut names_buf)
        .map_err(|e| format!("Failed to read snapshot names: {}", e))?;

    Ok(MftDriveSnapshotDump {
        drive_letter,
        entries,
        names_buf,
    })
}

pub fn diff_drive_dumps(
    old_dump: &MftDriveSnapshotDump,
    new_dump: &MftDriveSnapshotDump,
    exclude_patterns: &[String],
    max_items: usize,
) -> (usize, usize, usize, usize, bool, Vec<DiffFolderSummary>, Vec<DiffChangeItem>) {
    let excludes = normalize_exclude_patterns(exclude_patterns);

    let mut old_map: HashMap<u64, usize> = HashMap::with_capacity(old_dump.entries.len());
    for (i, e) in old_dump.entries.iter().enumerate() {
        old_map.insert(e.frn, i);
    }

    let mut new_map: HashMap<u64, usize> = HashMap::with_capacity(new_dump.entries.len());
    for (i, e) in new_dump.entries.iter().enumerate() {
        new_map.insert(e.frn, i);
    }

    let mut added_count = 0usize;
    let mut removed_count = 0usize;
    let mut renamed_count = 0usize;
    let mut filtered_noise_count = 0usize;
    let mut truncated = false;
    let mut all_for_summary: Vec<DiffChangeItem> = Vec::new();
    let mut items: Vec<DiffChangeItem> = Vec::new();

    // 1. Check Added & Renamed/Moved
    for new_e in &new_dump.entries {
        match old_map.get(&new_e.frn) {
            None => {
                if let Some(path) = new_dump.reconstruct_path(&new_map, new_e.frn) {
                    if is_noise_path(&path, &excludes) {
                        filtered_noise_count += 1;
                        continue;
                    }
                    added_count += 1;
                    let item = DiffChangeItem {
                        kind: "added".to_string(),
                        path,
                        old_path: None,
                        is_dir: new_e.is_dir,
                        old_size: None,
                        new_size: None,
                    };
                    if items.len() < max_items {
                        items.push(item.clone());
                    } else {
                        truncated = true;
                    }
                    all_for_summary.push(item);
                }
            }
            Some(&old_idx) => {
                let old_e = &old_dump.entries[old_idx];
                let old_name = old_dump.name_str(old_e);
                let new_name = new_dump.name_str(new_e);
                if old_e.parent_frn != new_e.parent_frn || old_name != new_name {
                    let new_path = new_dump
                        .reconstruct_path(&new_map, new_e.frn)
                        .unwrap_or_else(|| new_name.to_string());
                    let old_path = old_dump
                        .reconstruct_path(&old_map, old_e.frn)
                        .unwrap_or_else(|| old_name.to_string());
                    if is_noise_path(&new_path, &excludes) && is_noise_path(&old_path, &excludes) {
                        filtered_noise_count += 1;
                        continue;
                    }
                    renamed_count += 1;
                    let item = DiffChangeItem {
                        kind: "renamed".to_string(),
                        path: new_path,
                        old_path: Some(old_path),
                        is_dir: new_e.is_dir,
                        old_size: None,
                        new_size: None,
                    };
                    if items.len() < max_items {
                        items.push(item.clone());
                    } else {
                        truncated = true;
                    }
                    all_for_summary.push(item);
                }
            }
        }
    }

    // 2. Check Removed
    for old_e in &old_dump.entries {
        if !new_map.contains_key(&old_e.frn) {
            if let Some(path) = old_dump.reconstruct_path(&old_map, old_e.frn) {
                if is_noise_path(&path, &excludes) {
                    filtered_noise_count += 1;
                    continue;
                }
                removed_count += 1;
                let item = DiffChangeItem {
                    kind: "removed".to_string(),
                    path,
                    old_path: None,
                    is_dir: old_e.is_dir,
                    old_size: None,
                    new_size: None,
                };
                if items.len() < max_items {
                    items.push(item.clone());
                } else {
                    truncated = true;
                }
                all_for_summary.push(item);
            }
        }
    }

    let folder_summaries = build_folder_summaries(&all_for_summary);
    (
        added_count,
        removed_count,
        renamed_count,
        filtered_noise_count,
        truncated,
        folder_summaries,
        items,
    )
}

pub fn diff_search_items(
    old_items: &[SearchSnapshotItem],
    new_items: &[SearchSnapshotItem],
    exclude_patterns: &[String],
    max_items: usize,
) -> (usize, usize, usize, usize, bool, Vec<DiffFolderSummary>, Vec<DiffChangeItem>) {
    let excludes = normalize_exclude_patterns(exclude_patterns);

    let mut old_map: HashMap<String, &SearchSnapshotItem> = HashMap::with_capacity(old_items.len());
    for it in old_items {
        old_map.insert(it.path.to_lowercase(), it);
    }

    let mut new_map: HashMap<String, &SearchSnapshotItem> = HashMap::with_capacity(new_items.len());
    for it in new_items {
        new_map.insert(it.path.to_lowercase(), it);
    }

    let mut added_count = 0usize;
    let mut removed_count = 0usize;
    let mut modified_count = 0usize;
    let mut filtered_noise_count = 0usize;
    let mut truncated = false;
    let mut all_for_summary: Vec<DiffChangeItem> = Vec::new();
    let mut items: Vec<DiffChangeItem> = Vec::new();

    for new_it in new_items {
        if is_noise_path(&new_it.path, &excludes) {
            filtered_noise_count += 1;
            continue;
        }
        let key = new_it.path.to_lowercase();
        match old_map.get(&key) {
            None => {
                added_count += 1;
                let item = DiffChangeItem {
                    kind: "added".to_string(),
                    path: new_it.path.clone(),
                    old_path: None,
                    is_dir: new_it.is_dir,
                    old_size: None,
                    new_size: Some(new_it.size),
                };
                if items.len() < max_items {
                    items.push(item.clone());
                } else {
                    truncated = true;
                }
                all_for_summary.push(item);
            }
            Some(old_it) => {
                if !new_it.is_dir && (old_it.size != new_it.size || old_it.modified != new_it.modified) {
                    modified_count += 1;
                    let item = DiffChangeItem {
                        kind: "modified".to_string(),
                        path: new_it.path.clone(),
                        old_path: None,
                        is_dir: false,
                        old_size: Some(old_it.size),
                        new_size: Some(new_it.size),
                    };
                    if items.len() < max_items {
                        items.push(item.clone());
                    } else {
                        truncated = true;
                    }
                    all_for_summary.push(item);
                }
            }
        }
    }

    for old_it in old_items {
        if is_noise_path(&old_it.path, &excludes) {
            filtered_noise_count += 1;
            continue;
        }
        let key = old_it.path.to_lowercase();
        if !new_map.contains_key(&key) {
            removed_count += 1;
            let item = DiffChangeItem {
                kind: "removed".to_string(),
                path: old_it.path.clone(),
                old_path: None,
                is_dir: old_it.is_dir,
                old_size: Some(old_it.size),
                new_size: None,
            };
            if items.len() < max_items {
                items.push(item.clone());
            } else {
                truncated = true;
            }
            all_for_summary.push(item);
        }
    }

    let folder_summaries = build_folder_summaries(&all_for_summary);
    (
        added_count,
        removed_count,
        modified_count,
        filtered_noise_count,
        truncated,
        folder_summaries,
        items,
    )
}

#[tauri::command]
pub async fn mft_list_snapshots(app: AppHandle) -> Result<Vec<MftSnapshotMeta>, String> {
    let dir = snapshots_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut list = load_index_list(&dir);
        list.retain(|m| dir.join(&m.file_name).exists());
        list.reverse(); // newest first
        Ok(list)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn mft_delete_snapshot(app: AppHandle, snapshot_id: String) -> Result<(), String> {
    let dir = snapshots_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut list = load_index_list(&dir);
        if let Some(pos) = list.iter().position(|m| m.id == snapshot_id) {
            let removed = list.remove(pos);
            let _ = fs::remove_file(dir.join(&removed.file_name));
            save_index_list(&dir, &list)?;
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn mft_save_search_snapshot(
    app: AppHandle,
    name: String,
    query: String,
    folders: Vec<String>,
    items: Vec<SearchSnapshotItem>,
) -> Result<MftSnapshotMeta, String> {
    let dir = snapshots_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let now = Local::now();
        let id = format!("srch_{}", now.format("%Y%m%d_%H%M%S_%3f"));
        let file_name = format!("{}.srchsnap.json", id);
        let file_path = dir.join(&file_name);

        let json = serde_json::to_string(&items)
            .map_err(|e| format!("Failed to serialize search snapshot: {}", e))?;
        fs::write(&file_path, json.as_bytes())
            .map_err(|e| format!("Failed to write search snapshot: {}", e))?;
        let file_size_bytes = fs::metadata(&file_path).map(|m| m.len()).unwrap_or(0);

        let meta = MftSnapshotMeta {
            id,
            name: if name.trim().is_empty() {
                format!("Search ({})", now.format("%Y-%m-%d %H:%M"))
            } else {
                name.trim().to_string()
            },
            kind: "search".to_string(),
            created_at: now.format("%Y-%m-%d %H:%M:%S").to_string(),
            entry_count: items.len(),
            query,
            folders,
            drive_letter: String::new(),
            file_name,
            file_size_bytes,
        };

        let mut list = load_index_list(&dir);
        list.push(meta.clone());
        save_index_list(&dir, &list)?;
        Ok(meta)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn mft_diff_search_snapshot(
    app: AppHandle,
    snapshot_id: String,
    current_items: Vec<SearchSnapshotItem>,
    exclude_patterns: Vec<String>,
    max_items: Option<usize>,
) -> Result<MftDiffReport, String> {
    let dir = snapshots_dir(&app)?;
    let cap = max_items.unwrap_or(10_000).clamp(100, 50_000);
    tauri::async_runtime::spawn_blocking(move || {
        let started = Instant::now();
        let list = load_index_list(&dir);
        let meta = list
            .into_iter()
            .find(|m| m.id == snapshot_id && m.kind == "search")
            .ok_or_else(|| format!("Search snapshot not found: {}", snapshot_id))?;

        let raw = fs::read_to_string(dir.join(&meta.file_name))
            .map_err(|e| format!("Failed to read search snapshot: {}", e))?;
        let old_items: Vec<SearchSnapshotItem> = serde_json::from_str(&raw)
            .map_err(|e| format!("Failed to parse search snapshot: {}", e))?;

        let (added, removed, modified, noise, truncated, folder_summaries, items) =
            diff_search_items(&old_items, &current_items, &exclude_patterns, cap);

        Ok(MftDiffReport {
            snapshot_id: meta.id,
            snapshot_name: meta.name,
            snapshot_kind: meta.kind,
            snapshot_created_at: meta.created_at,
            compared_at: Local::now().format("%Y-%m-%d %H:%M:%S").to_string(),
            added_count: added,
            removed_count: removed,
            renamed_count: 0,
            modified_count: modified,
            filtered_noise_count: noise,
            truncated,
            elapsed_ms: started.elapsed().as_millis() as u64,
            folder_summaries,
            items,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

pub async fn save_drive_snapshot_impl(
    app: AppHandle,
    mft: Arc<MftIndex>,
    name: String,
) -> Result<MftSnapshotMeta, String> {
    let dir = snapshots_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let dump = mft.export_compact_snapshot()?;
        let now = Local::now();
        let id = format!("drv_{}", now.format("%Y%m%d_%H%M%S_%3f"));
        let file_name = format!("{}.mftsnap", id);
        let file_path = dir.join(&file_name);

        let file_size_bytes = write_drive_snapshot_bin(&file_path, &dump)?;

        let meta = MftSnapshotMeta {
            id,
            name: if name.trim().is_empty() {
                format!("Drive {}: ({})", dump.drive_letter, now.format("%Y-%m-%d %H:%M"))
            } else {
                name.trim().to_string()
            },
            kind: "drive".to_string(),
            created_at: now.format("%Y-%m-%d %H:%M:%S").to_string(),
            entry_count: dump.entries.len(),
            query: String::new(),
            folders: Vec::new(),
            drive_letter: dump.drive_letter,
            file_name,
            file_size_bytes,
        };

        let mut list = load_index_list(&dir);
        list.push(meta.clone());
        save_index_list(&dir, &list)?;
        Ok(meta)
    })
    .await
    .map_err(|e| e.to_string())?
}

pub async fn diff_drive_snapshot_impl(
    app: AppHandle,
    mft: Arc<MftIndex>,
    snapshot_id: String,
    exclude_patterns: Vec<String>,
    max_items: Option<usize>,
) -> Result<MftDiffReport, String> {
    let dir = snapshots_dir(&app)?;
    let cap = max_items.unwrap_or(10_000).clamp(100, 50_000);
    tauri::async_runtime::spawn_blocking(move || {
        let started = Instant::now();
        let list = load_index_list(&dir);
        let meta = list
            .into_iter()
            .find(|m| m.id == snapshot_id && m.kind == "drive")
            .ok_or_else(|| format!("Drive snapshot not found: {}", snapshot_id))?;

        let old_dump = read_drive_snapshot_bin(&dir.join(&meta.file_name))?;
        let new_dump = mft.export_compact_snapshot()?;

        let (added, removed, renamed, noise, truncated, folder_summaries, items) =
            diff_drive_dumps(&old_dump, &new_dump, &exclude_patterns, cap);

        Ok(MftDiffReport {
            snapshot_id: meta.id,
            snapshot_name: meta.name,
            snapshot_kind: meta.kind,
            snapshot_created_at: meta.created_at,
            compared_at: Local::now().format("%Y-%m-%d %H:%M:%S").to_string(),
            added_count: added,
            removed_count: removed,
            renamed_count: renamed,
            modified_count: 0,
            filtered_noise_count: noise,
            truncated,
            elapsed_ms: started.elapsed().as_millis() as u64,
            folder_summaries,
            items,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

fn scan_folder_items(folder_path: &str, exclude_patterns: &[String]) -> Result<Vec<SearchSnapshotItem>, String> {
    let root = Path::new(folder_path);
    if !root.exists() || !root.is_dir() {
        return Err(format!("Folder does not exist: {}", folder_path));
    }
    let excludes = normalize_exclude_patterns(exclude_patterns);
    let mut items = Vec::new();

    let walker = WalkDir::new(root).into_iter().filter_entry(|e| {
        if e.depth() == 0 {
            return true;
        }
        let p_str = e.path().to_string_lossy();
        !is_noise_path(&p_str, &excludes)
    });

    for entry in walker.flatten() {
        if entry.depth() == 0 {
            continue;
        }
        let path_str = entry.path().to_string_lossy().into_owned();
        let meta = entry.metadata().ok();
        let is_dir = meta.as_ref().map(|m| m.is_dir()).unwrap_or(false);
        let size = if is_dir {
            0
        } else {
            meta.as_ref().map(|m| m.len()).unwrap_or(0)
        };
        let modified = meta
            .and_then(|m| m.modified().ok())
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);

        items.push(SearchSnapshotItem {
            path: path_str,
            is_dir,
            size,
            modified,
        });
    }

    Ok(items)
}

#[tauri::command]
pub async fn mft_save_folder_snapshot(
    app: AppHandle,
    name: String,
    folder_path: String,
    exclude_patterns: Vec<String>,
) -> Result<MftSnapshotMeta, String> {
    let dir = snapshots_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let clean_folder = folder_path.trim().to_string();
        let items = scan_folder_items(&clean_folder, &exclude_patterns)?;
        let now = Local::now();
        let id = format!("fld_{}", now.format("%Y%m%d_%H%M%S_%3f"));
        let file_name = format!("{}.fldsnap.json", id);
        let file_path = dir.join(&file_name);

        let json = serde_json::to_string(&items)
            .map_err(|e| format!("Failed to serialize folder snapshot: {}", e))?;
        fs::write(&file_path, json.as_bytes())
            .map_err(|e| format!("Failed to write folder snapshot: {}", e))?;
        let file_size_bytes = fs::metadata(&file_path).map(|m| m.len()).unwrap_or(0);

        let folder_label = Path::new(&clean_folder)
            .file_name()
            .and_then(|n| n.to_str())
            .filter(|s| !s.is_empty())
            .unwrap_or(&clean_folder);

        let meta = MftSnapshotMeta {
            id,
            name: if name.trim().is_empty() {
                format!("Folder: {} ({})", folder_label, now.format("%Y-%m-%d %H:%M"))
            } else {
                name.trim().to_string()
            },
            kind: "folder".to_string(),
            created_at: now.format("%Y-%m-%d %H:%M:%S").to_string(),
            entry_count: items.len(),
            query: String::new(),
            folders: vec![clean_folder],
            drive_letter: String::new(),
            file_name,
            file_size_bytes,
        };

        let mut list = load_index_list(&dir);
        list.push(meta.clone());
        save_index_list(&dir, &list)?;
        Ok(meta)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn mft_diff_folder_snapshot(
    app: AppHandle,
    snapshot_id: String,
    exclude_patterns: Vec<String>,
    max_items: Option<usize>,
) -> Result<MftDiffReport, String> {
    let dir = snapshots_dir(&app)?;
    let cap = max_items.unwrap_or(10_000).clamp(100, 50_000);
    tauri::async_runtime::spawn_blocking(move || {
        let started = Instant::now();
        let list = load_index_list(&dir);
        let meta = list
            .into_iter()
            .find(|m| m.id == snapshot_id && m.kind == "folder")
            .ok_or_else(|| format!("Folder snapshot not found: {}", snapshot_id))?;

        let target_folder = meta
            .folders
            .first()
            .cloned()
            .ok_or_else(|| "Snapshot has no target folder path".to_string())?;

        let raw = fs::read_to_string(dir.join(&meta.file_name))
            .map_err(|e| format!("Failed to read folder snapshot: {}", e))?;
        let old_items: Vec<SearchSnapshotItem> = serde_json::from_str(&raw)
            .map_err(|e| format!("Failed to parse folder snapshot: {}", e))?;

        let current_items = scan_folder_items(&target_folder, &exclude_patterns)?;
        let (added, removed, modified, noise, truncated, folder_summaries, items) =
            diff_search_items(&old_items, &current_items, &exclude_patterns, cap);

        Ok(MftDiffReport {
            snapshot_id: meta.id,
            snapshot_name: meta.name,
            snapshot_kind: meta.kind,
            snapshot_created_at: meta.created_at,
            compared_at: Local::now().format("%Y-%m-%d %H:%M:%S").to_string(),
            added_count: added,
            removed_count: removed,
            renamed_count: 0,
            modified_count: modified,
            filtered_noise_count: noise,
            truncated,
            elapsed_ms: started.elapsed().as_millis() as u64,
            folder_summaries,
            items,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn mft_export_diff_report(
    target_path: String,
    format: String,
    report: MftDiffReport,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let content = if format.eq_ignore_ascii_case("csv") {
            let mut out = String::from("\u{FEFF}Type,IsDir,Path,OldPath,OldSize,NewSize\r\n");
            let esc = |s: &str| format!("\"{}\"", s.replace('"', "\"\""));
            for it in &report.items {
                out.push_str(&format!(
                    "{},{},{},{},{},{}\r\n",
                    it.kind,
                    if it.is_dir { "DIR" } else { "FILE" },
                    esc(&it.path),
                    esc(it.old_path.as_deref().unwrap_or("")),
                    it.old_size.map(|v| v.to_string()).unwrap_or_default(),
                    it.new_size.map(|v| v.to_string()).unwrap_or_default(),
                ));
            }
            out
        } else {
            let mut out = String::new();
            out.push_str(&format!("# MFT Change Report — {}\n\n", report.snapshot_name));
            out.push_str(&format!("- **Mode**: {}\n", report.snapshot_kind));
            out.push_str(&format!("- **Baseline Snapshot**: {}\n", report.snapshot_created_at));
            out.push_str(&format!("- **Compared At**: {}\n", report.compared_at));
            out.push_str(&format!(
                "- **Summary**: Added `{}`, Removed `{}`, Renamed/Moved `{}`, Modified `{}` (Noise filtered: `{}`)\n\n",
                report.added_count,
                report.removed_count,
                report.renamed_count,
                report.modified_count,
                report.filtered_noise_count
            ));
            if !report.folder_summaries.is_empty() {
                out.push_str("## Folder Summary (Top Changed Folders)\n\n");
                out.push_str("| Folder | + Added | - Removed | ~ Renamed | ✎ Modified | Total |\n");
                out.push_str("|---|---:|---:|---:|---:|---:|\n");
                for f in &report.folder_summaries {
                    out.push_str(&format!(
                        "| `{}` | {} | {} | {} | {} | {} |\n",
                        f.folder, f.added, f.removed, f.renamed, f.modified, f.total
                    ));
                }
                out.push('\n');
            }
            out.push_str("## Detailed Changes\n\n");
            for it in &report.items {
                let badge = match it.kind.as_str() {
                    "added" => "[+]",
                    "removed" => "[-]",
                    "renamed" => "[~]",
                    "modified" => "[M]",
                    _ => "[?]",
                };
                if let Some(ref old_p) = it.old_path {
                    out.push_str(&format!("- `{}` `{}` -> `{}`\n", badge, old_p, it.path));
                } else {
                    out.push_str(&format!("- `{}` `{}`\n", badge, it.path));
                }
            }
            out
        };

        fs::write(&target_path, content.as_bytes())
            .map_err(|e| format!("Failed to export report: {}", e))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_search_and_drive_diff_with_noise_filter() {
        // 1. Search snapshot diff
        let old = vec![
            SearchSnapshotItem { path: "C:\\Work\\a.txt".into(), is_dir: false, size: 100, modified: 10 },
            SearchSnapshotItem { path: "C:\\Work\\b.txt".into(), is_dir: false, size: 200, modified: 20 },
            SearchSnapshotItem { path: "C:\\Windows\\Temp\\noise.tmp".into(), is_dir: false, size: 50, modified: 5 },
        ];
        let new = vec![
            SearchSnapshotItem { path: "C:\\Work\\a.txt".into(), is_dir: false, size: 150, modified: 30 },
            SearchSnapshotItem { path: "C:\\Work\\c.txt".into(), is_dir: false, size: 300, modified: 40 },
            SearchSnapshotItem { path: "C:\\Windows\\Temp\\noise2.tmp".into(), is_dir: false, size: 60, modified: 6 },
        ];
        let excludes = vec!["C:\\Windows\\".to_string()];
        let (added, removed, modified, noise, _trunc, folders, _items) =
            diff_search_items(&old, &new, &excludes, 1000);
        assert_eq!(added, 1);
        assert_eq!(removed, 1);
        assert_eq!(modified, 1);
        assert_eq!(noise, 2);
        assert_eq!(folders.len(), 1);
        assert_eq!(folders[0].folder, "C:\\Work");

        // 2. Drive snapshot diff (added, removed, renamed)
        let mk_dump = |list: Vec<(u64, u64, &str, bool)>| {
            let mut names_buf = Vec::new();
            let mut entries = Vec::new();
            for (frn, parent_frn, name, is_dir) in list {
                let offset = names_buf.len() as u32;
                names_buf.extend_from_slice(name.as_bytes());
                entries.push(MftSnapshotEntry {
                    frn,
                    parent_frn,
                    name_offset: offset,
                    name_len: name.len() as u16,
                    is_dir,
                });
            }
            MftDriveSnapshotDump {
                drive_letter: "C".into(),
                entries,
                names_buf,
            }
        };

        let old_d = mk_dump(vec![
            (1, 0, "Work", true),
            (2, 1, "keep.txt", false),
            (3, 1, "old_name.txt", false),
            (4, 1, "deleted.txt", false),
        ]);
        let new_d = mk_dump(vec![
            (1, 0, "Work", true),
            (2, 1, "keep.txt", false),
            (3, 1, "new_name.txt", false),
            (5, 1, "added.txt", false),
        ]);
        let (da, dr, dren, _dn, _dt, _df, ditems) = diff_drive_dumps(&old_d, &new_d, &[], 1000);
        assert_eq!(da, 1);
        assert_eq!(dr, 1);
        assert_eq!(dren, 1);
        assert_eq!(ditems.len(), 3);
    }
}

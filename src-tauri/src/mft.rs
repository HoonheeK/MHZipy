use rayon::prelude::*;
use regex::RegexBuilder;
use std::collections::HashMap;
use std::fs::File;
use std::io::{BufReader, BufWriter, Read, Seek, SeekFrom, Write};
use std::mem::size_of;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, RwLock};
use windows::core::PCWSTR;
use windows::Win32::Foundation::{CloseHandle, ERROR_HANDLE_EOF, GENERIC_READ, HANDLE};
use windows::Win32::Storage::FileSystem::{
    CreateFileW, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_NORMAL, FILE_SHARE_READ,
    FILE_SHARE_WRITE, OPEN_EXISTING,
};
use windows::Win32::System::Ioctl::{
    FSCTL_ENUM_USN_DATA, FSCTL_QUERY_USN_JOURNAL, FSCTL_READ_USN_JOURNAL, MFT_ENUM_DATA_V0,
    READ_USN_JOURNAL_DATA_V0, USN_JOURNAL_DATA_V0, USN_REASON_FILE_CREATE, USN_REASON_FILE_DELETE,
    USN_REASON_RENAME_NEW_NAME, USN_REASON_RENAME_OLD_NAME, USN_RECORD_COMMON_HEADER,
    USN_RECORD_V2,
};
use windows::Win32::System::IO::DeviceIoControl;

const MFT_V2_MAGIC: [u8; 8] = *b"MHZMFT02";
const FLAG_IS_DIR: u8 = 1 << 0;
const FLAG_IS_ASCII: u8 = 1 << 1;

// 구버전(bincode) 인덱스 파일 하위 호환용 구조체
#[derive(Clone, Debug, serde::Deserialize)]
struct LegacyFileEntry {
    parent_frn: u64,
    name: String,
    is_dir: bool,
}

#[derive(serde::Deserialize)]
struct LegacyPersistentData {
    entries: Vec<(u64, LegacyFileEntry)>,
    next_usn: i64,
    journal_id: u64,
}

#[derive(Clone, Debug, serde::Serialize)]
pub struct FileChange {
    pub action: String,
    pub path: String,
    pub is_dir: bool,
}

/// 24바이트 고정 크기 엔트리 (파일별 힙 String 할당 제거)
#[derive(Clone, Copy)]
struct CompactEntry {
    frn: u64,
    parent_frn: u64,
    name_offset: u32,
    name_len: u16,
    flags: u8,
}

/// 단일 컴팩트 인덱스 저장소:
/// - `entries`: 연속 메모리 배열 (병렬 검색 시 캐시 효율 극대화)
/// - `names_buf`: 모든 파일명 UTF-8 바이트를 하나의 버퍼에 패킹 (개별 String 힙 할당 제거)
/// - `frn_to_idx`: FRN -> entries 인덱스 O(1) 조회/갱신/삭제
#[derive(Default)]
struct MftStore {
    entries: Vec<CompactEntry>,
    names_buf: Vec<u8>,
    frn_to_idx: HashMap<u64, u32>,
}

impl MftStore {
    fn with_capacity(entry_cap: usize, names_cap: usize) -> Self {
        Self {
            entries: Vec::with_capacity(entry_cap),
            names_buf: Vec::with_capacity(names_cap),
            frn_to_idx: HashMap::with_capacity(entry_cap),
        }
    }

    #[inline]
    fn name_bytes(&self, entry: &CompactEntry) -> &[u8] {
        let start = entry.name_offset as usize;
        let end = start + entry.name_len as usize;
        &self.names_buf[start..end]
    }

    #[inline]
    fn name_str(&self, entry: &CompactEntry) -> &str {
        // names_buf에는 유효한 UTF-8(&str)만 저장되며, 로드 시에도 UTF-8 검증을 수행함
        std::str::from_utf8(self.name_bytes(entry)).unwrap_or("")
    }

    fn upsert(&mut self, frn: u64, parent_frn: u64, name: &str, is_dir: bool) {
        let bytes = name.as_bytes();
        let name_len = match u16::try_from(bytes.len()) {
            Ok(l) => l,
            Err(_) => return, // 비정상적으로 긴 이름 무시
        };
        let mut flags = 0u8;
        if is_dir {
            flags |= FLAG_IS_DIR;
        }
        if name.is_ascii() {
            flags |= FLAG_IS_ASCII;
        }

        if let Some(&idx) = self.frn_to_idx.get(&frn) {
            let idx_usize = idx as usize;
            if let Some(existing) = self.entries.get_mut(idx_usize) {
                // 기존 슬롯에 들어가는 길이면 in-place 재사용
                if existing.name_len >= name_len {
                    let start = existing.name_offset as usize;
                    self.names_buf[start..start + bytes.len()].copy_from_slice(bytes);
                    existing.parent_frn = parent_frn;
                    existing.name_len = name_len;
                    existing.flags = flags;
                    return;
                }
                if let Ok(offset) = u32::try_from(self.names_buf.len()) {
                    self.names_buf.extend_from_slice(bytes);
                    existing.parent_frn = parent_frn;
                    existing.name_offset = offset;
                    existing.name_len = name_len;
                    existing.flags = flags;
                }
                return;
            }
        }

        let Ok(name_offset) = u32::try_from(self.names_buf.len()) else {
            return;
        };
        let Ok(idx) = u32::try_from(self.entries.len()) else {
            return;
        };
        self.names_buf.extend_from_slice(bytes);
        self.entries.push(CompactEntry {
            frn,
            parent_frn,
            name_offset,
            name_len,
            flags,
        });
        self.frn_to_idx.insert(frn, idx);
    }

    fn remove(&mut self, frn: u64) -> Option<CompactEntry> {
        let idx = self.frn_to_idx.remove(&frn)? as usize;
        let removed = self.entries.swap_remove(idx);
        if let Some(moved) = self.entries.get(idx) {
            self.frn_to_idx.insert(moved.frn, idx as u32);
        }
        Some(removed)
    }

    fn reconstruct_path(&self, drive_letter: &str, frn: u64) -> Option<PathBuf> {
        let mut path_parts: Vec<&str> = Vec::with_capacity(12);
        let mut current_frn = frn;

        // 무한 루프 방지 (최대 깊이 제한)
        for _ in 0..50 {
            if let Some(&idx) = self.frn_to_idx.get(&current_frn) {
                let entry = &self.entries[idx as usize];
                path_parts.push(self.name_str(entry));
                let parent = entry.parent_frn;

                if parent == current_frn || parent == 0 {
                    break;
                }

                // NTFS 루트 디렉터리 (Index 5) 체크
                if (parent & 0x0000_FFFF_FFFF_FFFF) == 5 {
                    break;
                }

                current_frn = parent;
            } else {
                // 부모가 없지만 루트(Index 5)인 경우
                if (current_frn & 0x0000_FFFF_FFFF_FFFF) == 5 {
                    break;
                }
                return None; // 부모 정보 유실 (삭제된 파일 등)
            }
        }

        path_parts.reverse();
        let root = if drive_letter.ends_with('\\') {
            drive_letter.to_string()
        } else {
            format!("{}\\", drive_letter)
        };
        let mut path = PathBuf::from(root);
        for part in path_parts {
            path.push(part);
        }
        Some(path)
    }
}

#[inline]
fn contains_ascii_ignore_case(haystack: &[u8], needle_lower: &[u8]) -> bool {
    let n_len = needle_lower.len();
    if n_len == 0 {
        return true;
    }
    if n_len > haystack.len() {
        return false;
    }
    let first = needle_lower[0];
    let last_start = haystack.len() - n_len;
    let mut i = 0;
    while i <= last_start {
        if haystack[i].to_ascii_lowercase() == first {
            let mut matched = true;
            let mut j = 1;
            while j < n_len {
                if haystack[i + j].to_ascii_lowercase() != needle_lower[j] {
                    matched = false;
                    break;
                }
                j += 1;
            }
            if matched {
                return true;
            }
        }
        i += 1;
    }
    false
}

// 전역 인덱스 저장소
pub struct MftIndex {
    store: RwLock<MftStore>,
    pub drive_letter: String,
    pub is_indexing: Arc<AtomicBool>,
    pub stop_monitoring: Arc<AtomicBool>,
}

impl MftIndex {
    pub fn new(drive_letter: String) -> Self {
        Self {
            store: RwLock::new(MftStore::default()),
            drive_letter,
            is_indexing: Arc::new(AtomicBool::new(false)),
            stop_monitoring: Arc::new(AtomicBool::new(false)),
        }
    }

    // 1. 볼륨 핸들 획득
    fn get_volume_handle(&self) -> Result<HANDLE, String> {
        let drive = &self.drive_letter;
        // \\.\C: 형식으로 변환
        let path_str = format!("\\\\.\\{}", drive.trim_end_matches('\\'));
        let mut path_wide: Vec<u16> = path_str.encode_utf16().collect();
        path_wide.push(0);

        unsafe {
            CreateFileW(
                PCWSTR(path_wide.as_ptr()),
                GENERIC_READ.0,
                FILE_SHARE_READ | FILE_SHARE_WRITE,
                None,
                OPEN_EXISTING,
                FILE_ATTRIBUTE_NORMAL,
                HANDLE(0),
            )
            .map_err(|e| {
                format!(
                    "Failed to open volume handle (Administrator privileges required): {}.\nTo perform direct MFT reading, MHFiles must be run as Administrator.",
                    e
                )
            })
        }
    }

    // 인덱스를 파일에 스트리밍 저장 (임시 Vec 복제 없이 단일 읽기 락에서 직접 기록)
    pub fn save_to_disk(&self, path: &Path, next_usn: i64, journal_id: u64) -> Result<(), String> {
        let store = self
            .store
            .read()
            .map_err(|e| format!("Failed to lock MFT store for save: {}", e))?;

        let file = File::create(path).map_err(|e| format!("Failed to create index file: {}", e))?;
        let mut writer = BufWriter::with_capacity(256 * 1024, file);

        writer
            .write_all(&MFT_V2_MAGIC)
            .and_then(|_| writer.write_all(&next_usn.to_le_bytes()))
            .and_then(|_| writer.write_all(&journal_id.to_le_bytes()))
            .and_then(|_| writer.write_all(&(store.entries.len() as u64).to_le_bytes()))
            .and_then(|_| writer.write_all(&(store.names_buf.len() as u64).to_le_bytes()))
            .and_then(|_| writer.write_all(&store.names_buf))
            .map_err(|e| format!("Failed to write index header/names: {}", e))?;

        let mut rec_buf = [0u8; 23];
        for entry in &store.entries {
            rec_buf[0..8].copy_from_slice(&entry.frn.to_le_bytes());
            rec_buf[8..16].copy_from_slice(&entry.parent_frn.to_le_bytes());
            rec_buf[16..20].copy_from_slice(&entry.name_offset.to_le_bytes());
            rec_buf[20..22].copy_from_slice(&entry.name_len.to_le_bytes());
            rec_buf[22] = entry.flags;
            writer
                .write_all(&rec_buf)
                .map_err(|e| format!("Failed to write index entry: {}", e))?;
        }

        writer
            .flush()
            .map_err(|e| format!("Failed to flush index file: {}", e))?;
        Ok(())
    }

    // 파일에서 인덱스를 스트리밍 로드 (v2 컴팩트 포맷 직접 로드 + 구버전 bincode 자동 마이그레이션)
    pub fn load_from_disk(&self, path: &Path) -> Result<(i64, u64), String> {
        let file = File::open(path).map_err(|e| format!("Failed to open index file: {}", e))?;
        let mut reader = BufReader::with_capacity(256 * 1024, file);

        let mut magic = [0u8; 8];
        reader
            .read_exact(&mut magic)
            .map_err(|e| format!("Failed to read index magic: {}", e))?;

        if magic == MFT_V2_MAGIC {
            let mut hdr = [0u8; 32];
            reader
                .read_exact(&mut hdr)
                .map_err(|e| format!("Failed to read index header: {}", e))?;

            let next_usn = i64::from_le_bytes(hdr[0..8].try_into().unwrap());
            let journal_id = u64::from_le_bytes(hdr[8..16].try_into().unwrap());
            let count = u64::from_le_bytes(hdr[16..24].try_into().unwrap()) as usize;
            let names_len = u64::from_le_bytes(hdr[24..32].try_into().unwrap()) as usize;

            let mut names_buf = vec![0u8; names_len];
            reader
                .read_exact(&mut names_buf)
                .map_err(|e| format!("Failed to read index names buffer: {}", e))?;

            // 전체 이름 버퍼가 유효한 UTF-8인지 1회 검증
            if std::str::from_utf8(&names_buf).is_err() {
                return Err("Corrupted MFT index names buffer (invalid UTF-8)".to_string());
            }

            let mut entries = Vec::with_capacity(count);
            let mut frn_to_idx = HashMap::with_capacity(count);
            let mut rec_buf = [0u8; 23];

            for idx in 0..count {
                reader
                    .read_exact(&mut rec_buf)
                    .map_err(|e| format!("Failed to read index entry {}: {}", idx, e))?;
                let frn = u64::from_le_bytes(rec_buf[0..8].try_into().unwrap());
                let parent_frn = u64::from_le_bytes(rec_buf[8..16].try_into().unwrap());
                let name_offset = u32::from_le_bytes(rec_buf[16..20].try_into().unwrap());
                let name_len = u16::from_le_bytes(rec_buf[20..22].try_into().unwrap());
                let flags = rec_buf[22];

                let end = (name_offset as usize).saturating_add(name_len as usize);
                if end > names_len {
                    return Err("Corrupted MFT index entry bounds".to_string());
                }

                frn_to_idx.insert(frn, idx as u32);
                entries.push(CompactEntry {
                    frn,
                    parent_frn,
                    name_offset,
                    name_len,
                    flags,
                });
            }

            let new_store = MftStore {
                entries,
                names_buf,
                frn_to_idx,
            };
            let mut guard = self
                .store
                .write()
                .map_err(|e| format!("Failed to lock MFT store for load: {}", e))?;
            *guard = new_store;
            return Ok((next_usn, journal_id));
        }

        // 구버전(bincode) 포맷 폴백 로드 후 v2로 자동 마이그레이션 저장
        reader
            .seek(SeekFrom::Start(0))
            .map_err(|e| format!("Failed to rewind legacy index file: {}", e))?;
        let persistent_data: LegacyPersistentData = bincode::deserialize_from(reader)
            .map_err(|e| format!("Failed to deserialize legacy index: {}", e))?;

        let count = persistent_data.entries.len();
        let mut new_store = MftStore::with_capacity(count, count.saturating_mul(24));
        for (frn, v) in persistent_data.entries {
            new_store.upsert(frn, v.parent_frn, &v.name, v.is_dir);
        }

        {
            let mut guard = self
                .store
                .write()
                .map_err(|e| format!("Failed to lock MFT store for legacy load: {}", e))?;
            *guard = new_store;
        }

        // 다음 시작부터 초고속 스트리밍 로드가 되도록 v2 포맷으로 조용히 업그레이드
        let _ = self.save_to_disk(path, persistent_data.next_usn, persistent_data.journal_id);

        Ok((persistent_data.next_usn, persistent_data.journal_id))
    }

    // 2. MFT 인덱싱 (FSCTL_ENUM_USN_DATA) - 로컬 컴팩트 스토어 구축 후 1회 스왑
    pub fn build_index(&self) -> Result<(usize, i64, u64), String> {
        // 이미 인덱싱 중이면 중복 실행 방지
        if self.is_indexing.swap(true, Ordering::SeqCst) {
            return Err(
                "MFT indexing is already in progress. Please wait until it completes.".to_string(),
            );
        }

        // 인덱싱 종료 시 is_indexing을 false로 되돌리는 RAII 가드
        struct IndexingGuard(Arc<AtomicBool>);
        impl Drop for IndexingGuard {
            fn drop(&mut self) {
                self.0.store(false, Ordering::SeqCst);
            }
        }
        let _guard = IndexingGuard(self.is_indexing.clone());

        // 기존에 동작 중인 모니터링 스레드가 있다면 중단 신호 전송
        self.stop_monitoring.store(true, Ordering::SeqCst);
        std::thread::sleep(std::time::Duration::from_millis(100));
        self.stop_monitoring.store(false, Ordering::SeqCst);

        let handle = self.get_volume_handle()?;

        // 1. 현재 USN 저널 상태 조회 (모니터링 시작점 확보)
        let mut journal_data = USN_JOURNAL_DATA_V0::default();
        let mut bytes_returned = 0u32;
        unsafe {
            DeviceIoControl(
                handle,
                FSCTL_QUERY_USN_JOURNAL,
                None,
                0,
                Some(&mut journal_data as *mut _ as *mut _),
                size_of::<USN_JOURNAL_DATA_V0>() as u32,
                Some(&mut bytes_returned),
                None,
            )
            .map_err(|e| format!("Failed to query USN journal: {}", e))?;
        }

        // MFT 열거 설정
        let mut mft_enum_data = MFT_ENUM_DATA_V0 {
            StartFileReferenceNumber: 0,
            LowUsn: 0,
            HighUsn: journal_data.NextUsn, // 스냅샷 시점 고정
        };

        let mut new_store = MftStore::with_capacity(262_144, 6 * 1024 * 1024);
        let mut buffer = vec![0u8; 1024 * 1024]; // 1MB 버퍼
        let mut name_scratch = String::with_capacity(256);
        let mut bytes_returned = 0u32;

        loop {
            let result = unsafe {
                DeviceIoControl(
                    handle,
                    FSCTL_ENUM_USN_DATA,
                    Some(&mft_enum_data as *const _ as *const _),
                    size_of::<MFT_ENUM_DATA_V0>() as u32,
                    Some(buffer.as_mut_ptr() as *mut _),
                    buffer.len() as u32,
                    Some(&mut bytes_returned),
                    None,
                )
            };

            if let Err(err) = result {
                if err.code() == ERROR_HANDLE_EOF.into() {
                    break; // 모든 데이터를 다 읽음
                }
                let _ = unsafe { CloseHandle(handle) };
                return Err(format!("DeviceIoControl failed: {:?}", err));
            }

            if bytes_returned < 8 {
                break;
            }
            let next_frn = unsafe { *(buffer.as_ptr() as *const u64) };
            mft_enum_data.StartFileReferenceNumber = next_frn;

            // 레코드 파싱
            let mut offset = 8;
            while offset < bytes_returned as usize {
                let record_header =
                    unsafe { &*(buffer.as_ptr().add(offset) as *const USN_RECORD_COMMON_HEADER) };
                let record_len = record_header.RecordLength as usize;

                if record_len == 0 || offset + record_len > bytes_returned as usize {
                    break;
                }

                let record = unsafe { &*(buffer.as_ptr().add(offset) as *const USN_RECORD_V2) };
                let name_len = record.FileNameLength as usize;
                let name_offset = record.FileNameOffset as usize;

                if name_len > 0 {
                    let name_ptr =
                        unsafe { (record as *const _ as *const u8).add(name_offset) as *const u16 };
                    let name_slice = unsafe { std::slice::from_raw_parts(name_ptr, name_len / 2) };

                    // 스크래치 문자열을 재사용하여 파일별 임시 String 힙 할당 제거
                    name_scratch.clear();
                    for ch in std::char::decode_utf16(name_slice.iter().copied()) {
                        name_scratch.push(ch.unwrap_or(std::char::REPLACEMENT_CHARACTER));
                    }

                    let frn = record.FileReferenceNumber;
                    let parent_frn = record.ParentFileReferenceNumber;
                    let is_dir = (record.FileAttributes & FILE_ATTRIBUTE_DIRECTORY.0) != 0;

                    new_store.upsert(frn, parent_frn, &name_scratch, is_dir);
                }

                offset += record_len;
            }
        }

        let _ = unsafe { CloseHandle(handle) };

        let count = new_store.entries.len();
        new_store.entries.shrink_to_fit();
        new_store.names_buf.shrink_to_fit();
        new_store.frn_to_idx.shrink_to_fit();

        let mut guard = self
            .store
            .write()
            .map_err(|e| format!("Failed to lock MFT store after build: {}", e))?;
        *guard = new_store;

        Ok((count, journal_data.NextUsn, journal_data.UsnJournalID))
    }

    // 4. USN 저널 모니터링 (실시간 업데이트)
    pub fn monitor<F>(&self, start_usn: i64, journal_id: u64, on_change: F)
    where
        F: Fn(Vec<FileChange>) + Send + Sync + 'static,
    {
        if let Ok(handle) = self.get_volume_handle() {
            let mut read_data = READ_USN_JOURNAL_DATA_V0 {
                StartUsn: start_usn,
                // 처리 대상 이벤트(생성/삭제/이름변경)만 수신하여 불필요한 웨이크업 제거
                ReasonMask: USN_REASON_FILE_CREATE
                    | USN_REASON_FILE_DELETE
                    | USN_REASON_RENAME_OLD_NAME
                    | USN_REASON_RENAME_NEW_NAME,
                ReturnOnlyOnClose: 0,
                Timeout: 1,
                BytesToWaitFor: 0,
                UsnJournalID: journal_id,
            };

            let mut buffer = vec![0u8; 64 * 1024];
            let mut bytes_returned = 0u32;

            loop {
                if self.stop_monitoring.load(Ordering::SeqCst) {
                    let _ = unsafe { CloseHandle(handle) };
                    break;
                }

                let result = unsafe {
                    DeviceIoControl(
                        handle,
                        FSCTL_READ_USN_JOURNAL,
                        Some(&read_data as *const _ as *const _),
                        size_of::<READ_USN_JOURNAL_DATA_V0>() as u32,
                        Some(buffer.as_mut_ptr() as *mut _),
                        buffer.len() as u32,
                        Some(&mut bytes_returned),
                        None,
                    )
                };

                if result.is_ok() && bytes_returned > 8 {
                    let next_usn = unsafe { *(buffer.as_ptr() as *const i64) };
                    read_data.StartUsn = next_usn;

                    let mut changes = Vec::new();
                    let mut offset = 8;

                    // 버퍼 단위 1회 쓰기 락으로 인덱스 일괄 반영 및 경로 재구성
                    if let Ok(mut store) = self.store.write() {
                        while offset < bytes_returned as usize {
                            let record_header = unsafe {
                                &*(buffer.as_ptr().add(offset) as *const USN_RECORD_COMMON_HEADER)
                            };
                            let record_len = record_header.RecordLength as usize;

                            if record_len == 0 || offset + record_len > bytes_returned as usize {
                                break;
                            }

                            let record =
                                unsafe { &*(buffer.as_ptr().add(offset) as *const USN_RECORD_V2) };
                            let frn = record.FileReferenceNumber;
                            let name_len = record.FileNameLength as usize;
                            let name_offset = record.FileNameOffset as usize;

                            if name_len > 0 {
                                let name_ptr = unsafe {
                                    (record as *const _ as *const u8).add(name_offset) as *const u16
                                };
                                let name_slice =
                                    unsafe { std::slice::from_raw_parts(name_ptr, name_len / 2) };
                                let name = String::from_utf16_lossy(name_slice);

                                if (record.Reason
                                    & (USN_REASON_FILE_DELETE | USN_REASON_RENAME_OLD_NAME))
                                    != 0
                                {
                                    if let Some(&idx) = store.frn_to_idx.get(&frn) {
                                        let entry = store.entries[idx as usize];
                                        let is_dir = (entry.flags & FLAG_IS_DIR) != 0;
                                        if let Some(full_path) =
                                            store.reconstruct_path(&self.drive_letter, frn)
                                        {
                                            changes.push(FileChange {
                                                action: "delete".to_string(),
                                                path: full_path.to_string_lossy().into_owned(),
                                                is_dir,
                                            });
                                        }
                                    }
                                    store.remove(frn);
                                } else if (record.Reason
                                    & (USN_REASON_FILE_CREATE | USN_REASON_RENAME_NEW_NAME))
                                    != 0
                                {
                                    let parent_frn = record.ParentFileReferenceNumber;
                                    let is_dir =
                                        (record.FileAttributes & FILE_ATTRIBUTE_DIRECTORY.0) != 0;
                                    store.upsert(frn, parent_frn, &name, is_dir);

                                    if let Some(parent_path) =
                                        store.reconstruct_path(&self.drive_letter, parent_frn)
                                    {
                                        let full_path = parent_path.join(&name);
                                        changes.push(FileChange {
                                            action: "create".to_string(),
                                            path: full_path.to_string_lossy().into_owned(),
                                            is_dir,
                                        });
                                    }
                                }
                            }

                            offset += record_len;
                        }
                    }

                    if !changes.is_empty() {
                        on_change(changes);
                    }
                } else {
                    std::thread::sleep(std::time::Duration::from_millis(500));
                }
            }
        }
    }

    // 3. 검색 및 경로 재구성 (연속 메모리 병렬 스캔 + 제로 할당 ASCII 매칭 + 폴더/파일 유형/제외 필터)
    pub fn search(
        &self,
        query: &str,
        use_regex: bool,
        folder_paths: Option<&[String]>,
        file_type: Option<&str>,
        exclude_file_type: bool,
        exclude_terms: Option<&[String]>,
    ) -> Vec<PathBuf> {
        let Ok(store) = self.store.read() else {
            return Vec::new();
        };

        // 폴더 필터 전처리: 소문자 + 백슬래시 정규화 (심볼릭 링크/정션 실제 경로도 함께 포함)
        let mut normalized_folders: Vec<(String, String)> = Vec::new();
        if let Some(paths) = folder_paths {
            for p in paths {
                let raw = p.trim();
                if raw.is_empty() {
                    continue;
                }
                let mut push_norm = |s: &str| {
                    let clean = s
                        .trim()
                        .trim_start_matches(r"\\?\")
                        .replace('/', "\\")
                        .trim_end_matches('\\')
                        .to_lowercase();
                    if !clean.is_empty() && !normalized_folders.iter().any(|(c, _)| c == &clean) {
                        let prefix = format!("{}\\", clean);
                        normalized_folders.push((clean, prefix));
                    }
                };
                push_norm(raw);
                if let Ok(canon) = std::fs::canonicalize(raw) {
                    push_norm(&canon.to_string_lossy());
                }
            }
        }

        // 선택된 폴더가 있는데 현재 MFT 드라이브와 일치하는 경로가 하나도 없으면 즉시 빈 결과 반환
        if !normalized_folders.is_empty() {
            let drive_prefix = format!(
                "{}:",
                self.drive_letter.trim_end_matches(':').to_lowercase()
            );
            let has_matching_drive = normalized_folders
                .iter()
                .any(|(clean, _)| clean.starts_with(&drive_prefix));
            if !has_matching_drive {
                return Vec::new();
            }
        }

        let type_filter = file_type.unwrap_or("All");

        // 제외어 통합: 명시적 exclude_terms + (비-정규식 모드일 때) 검색어 내 "-단어" 토큰
        let mut all_excludes: Vec<String> = exclude_terms
            .map(|terms| {
                terms
                    .iter()
                    .map(|t| {
                        t.trim()
                            .trim_start_matches('-')
                            .replace('/', "\\")
                            .to_lowercase()
                    })
                    .filter(|t| !t.is_empty())
                    .collect()
            })
            .unwrap_or_default();

        let mut include_tokens: Vec<String> = Vec::new();
        let regex = if use_regex {
            RegexBuilder::new(query).case_insensitive(true).build().ok()
        } else {
            for raw_tok in query.split_whitespace() {
                if raw_tok.len() > 1 && raw_tok.starts_with('-') {
                    let ex = raw_tok[1..].replace('/', "\\").to_lowercase();
                    if !ex.is_empty() && !all_excludes.contains(&ex) {
                        all_excludes.push(ex);
                    }
                } else if !raw_tok.is_empty() {
                    include_tokens.push(raw_tok.to_lowercase());
                }
            }
            None
        };

        let single_ascii_token: Option<Vec<u8>> =
            if !use_regex && include_tokens.len() == 1 && include_tokens[0].is_ascii() {
                Some(include_tokens[0].as_bytes().to_vec())
            } else {
                None
            };

        const MAX_MATCHES: usize = 500;
        let found_count = AtomicUsize::new(0);

        let matches_file_type = |entry: &CompactEntry, name: &str| -> bool {
            if type_filter == "All" || type_filter.is_empty() {
                return true;
            }
            let is_dir = (entry.flags & FLAG_IS_DIR) != 0;
            let type_match = if type_filter == "Folder" {
                is_dir
            } else if is_dir {
                false
            } else {
                match name.rfind('.') {
                    Some(idx) if idx > 0 => {
                        let ext = name[idx + 1..].to_ascii_lowercase();
                        match type_filter {
                            "Image" => matches!(
                                ext.as_str(),
                                "jpg" | "jpeg" | "png" | "gif" | "bmp" | "webp" | "svg"
                            ),
                            "Video" => {
                                matches!(ext.as_str(), "mp4" | "mkv" | "avi" | "mov" | "webm")
                            }
                            "Audio" => matches!(ext.as_str(), "mp3" | "wav" | "ogg" | "flac"),
                            "Archive" => {
                                matches!(ext.as_str(), "zip" | "rar" | "7z" | "tar" | "gz")
                            }
                            "Document" => matches!(
                                ext.as_str(),
                                "pdf"
                                    | "doc"
                                    | "docx"
                                    | "xls"
                                    | "xlsx"
                                    | "ppt"
                                    | "pptx"
                                    | "txt"
                                    | "md"
                            ),
                            "Code" => matches!(
                                ext.as_str(),
                                "js" | "ts"
                                    | "tsx"
                                    | "jsx"
                                    | "html"
                                    | "css"
                                    | "json"
                                    | "rs"
                                    | "py"
                                    | "java"
                            ),
                            _ => true,
                        }
                    }
                    _ => false,
                }
            };
            if exclude_file_type {
                !type_match
            } else {
                type_match
            }
        };

        let matched_paths: Vec<PathBuf> = store
            .entries
            .par_iter()
            .filter_map(|entry| {
                if found_count.load(Ordering::Relaxed) >= MAX_MATCHES {
                    return None;
                }
                let name = store.name_str(entry);
                if !matches_file_type(entry, name) {
                    return None;
                }

                let is_match = if let Some(re) = &regex {
                    re.is_match(name)
                } else if let Some(ref single_bytes) = single_ascii_token {
                    contains_ascii_ignore_case(store.name_bytes(entry), single_bytes)
                } else if include_tokens.is_empty() {
                    true
                } else if (entry.flags & FLAG_IS_ASCII) != 0
                    && include_tokens.iter().any(|t| !t.is_ascii())
                {
                    false
                } else {
                    let name_lower = name.to_lowercase();
                    include_tokens.iter().all(|tok| name_lower.contains(tok))
                };

                if !is_match {
                    return None;
                }

                // 빠른 이름 단위 제외어 체크 (경로 재구성 전 1차 필터)
                if !all_excludes.is_empty() {
                    let name_lower = name.to_lowercase();
                    if all_excludes.iter().any(|ex| name_lower.contains(ex)) {
                        return None;
                    }
                }

                let path = store.reconstruct_path(&self.drive_letter, entry.frn)?;
                if !normalized_folders.is_empty() || !all_excludes.is_empty() {
                    let path_lower = path.to_string_lossy().to_lowercase();
                    if !normalized_folders.is_empty() {
                        let in_folder = normalized_folders.iter().any(|(clean, prefix)| {
                            path_lower.starts_with(prefix) || path_lower == *clean
                        });
                        if !in_folder {
                            return None;
                        }
                    }
                    if !all_excludes.is_empty()
                        && all_excludes.iter().any(|ex| path_lower.contains(ex))
                    {
                        return None;
                    }
                }

                if found_count.fetch_add(1, Ordering::Relaxed) < MAX_MATCHES {
                    return Some(path);
                }
                None
            })
            .collect();

        matched_paths.into_iter().take(MAX_MATCHES).collect()
    }

    /// 현재 메모리의 MFT 인덱스를 컴팩트 스냅샷 데이터로 추출 (드라이브 전체 변화 비교용)
    pub fn export_compact_snapshot(&self) -> Result<MftDriveSnapshotDump, String> {
        let store = self
            .store
            .read()
            .map_err(|_| "Failed to lock MFT store".to_string())?;
        if store.entries.is_empty() {
            return Err("MFT index is empty. Please build the MFT index first.".to_string());
        }
        let entries = store
            .entries
            .iter()
            .map(|e| MftSnapshotEntry {
                frn: e.frn,
                parent_frn: e.parent_frn,
                name_offset: e.name_offset,
                name_len: e.name_len,
                is_dir: (e.flags & FLAG_IS_DIR) != 0,
            })
            .collect();
        Ok(MftDriveSnapshotDump {
            drive_letter: self.drive_letter.clone(),
            entries,
            names_buf: store.names_buf.clone(),
        })
    }
}

#[derive(Clone, Debug)]
pub struct MftSnapshotEntry {
    pub frn: u64,
    pub parent_frn: u64,
    pub name_offset: u32,
    pub name_len: u16,
    pub is_dir: bool,
}

pub struct MftDriveSnapshotDump {
    pub drive_letter: String,
    pub entries: Vec<MftSnapshotEntry>,
    pub names_buf: Vec<u8>,
}

impl MftDriveSnapshotDump {
    #[inline]
    pub fn name_str(&self, e: &MftSnapshotEntry) -> &str {
        let start = e.name_offset as usize;
        let end = (start + e.name_len as usize).min(self.names_buf.len());
        std::str::from_utf8(&self.names_buf[start..end]).unwrap_or("")
    }

    pub fn reconstruct_path(&self, frn_map: &HashMap<u64, usize>, frn: u64) -> Option<String> {
        let mut parts: Vec<&str> = Vec::with_capacity(12);
        let mut cur = frn;
        for _ in 0..64 {
            let Some(&idx) = frn_map.get(&cur) else {
                break;
            };
            let entry = &self.entries[idx];
            parts.push(self.name_str(entry));
            if entry.parent_frn == cur || entry.parent_frn == 0 {
                break;
            }
            cur = entry.parent_frn;
        }
        if parts.is_empty() {
            return None;
        }
        let mut out = String::with_capacity(64);
        out.push_str(&self.drive_letter);
        out.push_str(":\\");
        for (i, part) in parts.iter().rev().enumerate() {
            if i > 0 {
                out.push('\\');
            }
            out.push_str(part);
        }
        Some(out)
    }
}

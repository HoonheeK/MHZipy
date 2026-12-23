use dashmap::DashMap;
use encoding_rs::Encoding;
use memchr::memchr_iter;
use serde::{Deserialize, Serialize};
use std::fs::{self, File};
use std::io::{BufRead, BufReader, BufWriter, Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;

/// Store a byte-offset checkpoint every 64 lines.
/// For a 1,000,000-line (100MB) file, this uses only ~125 KB of RAM
/// while keeping random viewport seeks under ~0.2 ms.
const CHECKPOINT_STRIDE: usize = 64;

/// Streaming buffer size (1 MB) for fast sequential I/O.
const IO_BUFFER_SIZE: usize = 1024 * 1024;

/// Maximum undo history entries kept per session.
const MAX_UNDO_HISTORY: usize = 200;

/// Global monotonic counter for generating unique session IDs.
static SESSION_COUNTER: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum EncodingKind {
    Utf8,
    Utf8Bom,
    Utf16Le,
    Utf16Be,
    Other(&'static Encoding),
}

impl EncodingKind {
    fn from_label(label: &str) -> Self {
        let clean = label.trim();
        if clean.eq_ignore_ascii_case("UTF-8 with BOM") || clean.eq_ignore_ascii_case("utf-8-bom") {
            return Self::Utf8Bom;
        }
        if clean.eq_ignore_ascii_case("UTF-8") || clean.eq_ignore_ascii_case("utf8") {
            return Self::Utf8;
        }
        if clean.eq_ignore_ascii_case("UTF-16 LE") || clean.eq_ignore_ascii_case("utf-16le") {
            return Self::Utf16Le;
        }
        if clean.eq_ignore_ascii_case("UTF-16 BE") || clean.eq_ignore_ascii_case("utf-16be") {
            return Self::Utf16Be;
        }
        if let Some(enc) = Encoding::for_label(clean.as_bytes()) {
            if enc == encoding_rs::UTF_8 {
                Self::Utf8
            } else if enc == encoding_rs::UTF_16LE {
                Self::Utf16Le
            } else if enc == encoding_rs::UTF_16BE {
                Self::Utf16Be
            } else {
                Self::Other(enc)
            }
        } else {
            Self::Utf8
        }
    }

    fn display_name(&self) -> String {
        match self {
            Self::Utf8 => "UTF-8".to_string(),
            Self::Utf8Bom => "UTF-8 with BOM".to_string(),
            Self::Utf16Le => "UTF-16 LE".to_string(),
            Self::Utf16Be => "UTF-16 BE".to_string(),
            Self::Other(enc) => enc.name().to_string(),
        }
    }

    fn is_utf16(&self) -> bool {
        matches!(self, Self::Utf16Le | Self::Utf16Be)
    }

    fn bom_bytes(&self) -> &'static [u8] {
        match self {
            Self::Utf8Bom => &[0xEF, 0xBB, 0xBF],
            Self::Utf16Le => &[0xFF, 0xFE],
            Self::Utf16Be => &[0xFE, 0xFF],
            _ => &[],
        }
    }

    fn decode_line(&self, raw: &[u8]) -> String {
        match self {
            Self::Utf8 | Self::Utf8Bom => match std::str::from_utf8(raw) {
                Ok(s) => s.to_string(),
                Err(_) => String::from_utf8_lossy(raw).into_owned(),
            },
            Self::Utf16Le => {
                let (cow, _) = encoding_rs::UTF_16LE.decode_without_bom_handling(raw);
                cow.into_owned()
            }
            Self::Utf16Be => {
                let (cow, _) = encoding_rs::UTF_16BE.decode_without_bom_handling(raw);
                cow.into_owned()
            }
            Self::Other(enc) => {
                let (cow, _) = enc.decode_without_bom_handling(raw);
                cow.into_owned()
            }
        }
    }

    fn encode_str(&self, s: &str) -> Vec<u8> {
        match self {
            Self::Utf8 | Self::Utf8Bom => s.as_bytes().to_vec(),
            Self::Utf16Le => {
                let mut out = Vec::with_capacity(s.len() * 2);
                for u in s.encode_utf16() {
                    out.extend_from_slice(&u.to_le_bytes());
                }
                out
            }
            Self::Utf16Be => {
                let mut out = Vec::with_capacity(s.len() * 2);
                for u in s.encode_utf16() {
                    out.extend_from_slice(&u.to_be_bytes());
                }
                out
            }
            Self::Other(enc) => {
                let (cow, _, _) = enc.encode(s);
                cow.into_owned()
            }
        }
    }
}

/// A contiguous run of lines in the logical document.
#[derive(Debug, Clone)]
enum LineRun {
    /// Unmodified lines from the base file on disk: [start_line .. start_line + count)
    Original { start_line: usize, count: usize },
    /// Modified or newly inserted lines stored in memory
    Modified(Vec<String>),
}

impl LineRun {
    fn len(&self) -> usize {
        match self {
            Self::Original { count, .. } => *count,
            Self::Modified(v) => v.len(),
        }
    }
}

#[derive(Debug, Clone)]
struct UndoEntry {
    runs_before: Vec<LineRun>,
    total_lines_before: usize,
    focus_line_before: usize,
    runs_after: Vec<LineRun>,
    total_lines_after: usize,
    focus_line_after: usize,
}

#[derive(Debug)]
pub struct LargeTextSession {
    path: String,
    file_size: u64,
    encoding: EncodingKind,
    bom_len: u64,
    line_ending: String,
    /// Byte offset of every `CHECKPOINT_STRIDE`-th base line (0, 64, 128, ...).
    checkpoints: Vec<u64>,
    base_total_lines: usize,
    /// Logical document represented as a piece-list of line runs.
    runs: Vec<LineRun>,
    total_lines: usize,
    is_dirty: bool,
    undo_stack: Vec<UndoEntry>,
    redo_stack: Vec<UndoEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LargeTextMeta {
    pub session_id: String,
    pub path: String,
    pub file_size: u64,
    pub total_lines: usize,
    pub encoding: String,
    pub line_ending: String,
    pub is_dirty: bool,
    pub can_undo: bool,
    pub can_redo: bool,
    pub open_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LargeTextLine {
    pub line_number: usize, // 1-based for display
    pub text: String,
    pub modified: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LargeTextLinesResponse {
    pub start_line: usize, // 0-based
    pub total_lines: usize,
    pub lines: Vec<LargeTextLine>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LargeTextEditResult {
    pub total_lines: usize,
    pub is_dirty: bool,
    pub can_undo: bool,
    pub can_redo: bool,
    pub focus_line: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LargeSearchMatch {
    pub line: usize, // 0-based line index
    pub col: usize,  // 0-based char column
    pub len: usize,  // match length in chars
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LargeSearchResult {
    pub matches: Vec<LargeSearchMatch>,
    pub total_found: usize,
    pub truncated: bool,
    pub elapsed_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LargeReplaceAllResult {
    pub replaced_count: usize,
    pub total_lines: usize,
    pub is_dirty: bool,
    pub can_undo: bool,
    pub can_redo: bool,
    pub elapsed_ms: u64,
}

pub struct LargeTextManager {
    sessions: DashMap<String, Arc<Mutex<LargeTextSession>>>,
}

impl Default for LargeTextManager {
    fn default() -> Self {
        Self::new()
    }
}

impl LargeTextManager {
    pub fn new() -> Self {
        Self {
            sessions: DashMap::new(),
        }
    }

    pub fn open(
        &self,
        path: String,
        encoding_override: Option<String>,
    ) -> Result<LargeTextMeta, String> {
        let started = Instant::now();
        let session = LargeTextSession::open(path, encoding_override)?;
        let elapsed = started.elapsed().as_millis() as u64;
        let id_num = SESSION_COUNTER.fetch_add(1, Ordering::Relaxed);
        let session_id = format!("lt_{}", id_num);
        let meta = session.meta(&session_id, elapsed);
        self.sessions
            .insert(session_id, Arc::new(Mutex::new(session)));
        Ok(meta)
    }

    fn get_session(&self, session_id: &str) -> Result<Arc<Mutex<LargeTextSession>>, String> {
        self.sessions
            .get(session_id)
            .map(|entry| Arc::clone(entry.value()))
            .ok_or_else(|| format!("Large text session not found: {}", session_id))
    }

    pub fn close(&self, session_id: &str) {
        self.sessions.remove(session_id);
    }

    pub fn get_lines(
        &self,
        session_id: &str,
        start_line: usize,
        count: usize,
    ) -> Result<LargeTextLinesResponse, String> {
        let arc = self.get_session(session_id)?;
        let session = arc.lock().map_err(|_| "Session lock poisoned".to_string())?;
        session.get_lines(start_line, count)
    }

    pub fn replace_lines(
        &self,
        session_id: &str,
        start_line: usize,
        delete_count: usize,
        new_lines: Vec<String>,
    ) -> Result<LargeTextEditResult, String> {
        let arc = self.get_session(session_id)?;
        let mut session = arc.lock().map_err(|_| "Session lock poisoned".to_string())?;
        session.replace_lines(start_line, delete_count, new_lines)
    }

    pub fn undo(&self, session_id: &str) -> Result<LargeTextEditResult, String> {
        let arc = self.get_session(session_id)?;
        let mut session = arc.lock().map_err(|_| "Session lock poisoned".to_string())?;
        session.undo()
    }

    pub fn redo(&self, session_id: &str) -> Result<LargeTextEditResult, String> {
        let arc = self.get_session(session_id)?;
        let mut session = arc.lock().map_err(|_| "Session lock poisoned".to_string())?;
        session.redo()
    }

    pub fn search(
        &self,
        session_id: &str,
        query: &str,
        case_sensitive: bool,
        max_matches: usize,
    ) -> Result<LargeSearchResult, String> {
        let arc = self.get_session(session_id)?;
        let session = arc.lock().map_err(|_| "Session lock poisoned".to_string())?;
        session.search(query, case_sensitive, max_matches)
    }

    pub fn replace_all(
        &self,
        session_id: &str,
        query: &str,
        replacement: &str,
        case_sensitive: bool,
    ) -> Result<LargeReplaceAllResult, String> {
        let arc = self.get_session(session_id)?;
        let mut session = arc.lock().map_err(|_| "Session lock poisoned".to_string())?;
        session.replace_all(query, replacement, case_sensitive)
    }

    pub fn save(
        &self,
        session_id: &str,
        encoding_override: Option<String>,
    ) -> Result<LargeTextMeta, String> {
        let started = Instant::now();
        let arc = self.get_session(session_id)?;
        let mut session = arc.lock().map_err(|_| "Session lock poisoned".to_string())?;
        session.save(encoding_override)?;
        let elapsed = started.elapsed().as_millis() as u64;
        Ok(session.meta(session_id, elapsed))
    }

    pub fn update_path(&self, session_id: &str, new_path: String) -> Result<(), String> {
        let arc = self.get_session(session_id)?;
        let mut session = arc.lock().map_err(|_| "Session lock poisoned".to_string())?;
        session.path = new_path;
        Ok(())
    }
}

/// Detect encoding and BOM length from a sample slice (up to 64KB).
fn detect_encoding(sample: &[u8], explicit: Option<&str>) -> (EncodingKind, u64) {
    if let Some(enc_name) = explicit {
        let kind = EncodingKind::from_label(enc_name);
        let bom_len = match kind {
            EncodingKind::Utf8Bom if sample.starts_with(&[0xEF, 0xBB, 0xBF]) => 3,
            EncodingKind::Utf16Le if sample.starts_with(&[0xFF, 0xFE]) => 2,
            EncodingKind::Utf16Be if sample.starts_with(&[0xFE, 0xFF]) => 2,
            _ => 0,
        };
        return (kind, bom_len);
    }

    if sample.starts_with(&[0xEF, 0xBB, 0xBF]) {
        return (EncodingKind::Utf8Bom, 3);
    }
    if sample.starts_with(&[0xFF, 0xFE]) {
        return (EncodingKind::Utf16Le, 2);
    }
    if sample.starts_with(&[0xFE, 0xFF]) {
        return (EncodingKind::Utf16Be, 2);
    }

    // Trim trailing partial UTF-8 sequence (up to 3 bytes) at sample boundary
    let mut check_len = sample.len();
    let min_len = sample.len().saturating_sub(3);
    while check_len > min_len && (sample[check_len - 1] & 0xC0) == 0x80 {
        check_len -= 1;
    }
    if check_len > min_len && (sample[check_len - 1] & 0x80) != 0 {
        // Check if this lead byte is incomplete at the boundary
        let b = sample[check_len - 1];
        let needed = if b & 0xE0 == 0xC0 {
            2
        } else if b & 0xF0 == 0xE0 {
            3
        } else if b & 0xF8 == 0xF0 {
            4
        } else {
            1
        };
        if sample.len() - (check_len - 1) < needed {
            check_len -= 1;
        } else {
            check_len = sample.len();
        }
    } else {
        check_len = sample.len();
    }

    if std::str::from_utf8(&sample[..check_len]).is_ok() {
        return (EncodingKind::Utf8, 0);
    }

    // Try EUC-KR (CP949)
    let (_, had_errors) = encoding_rs::EUC_KR.decode_without_bom_handling(&sample[..check_len]);
    if !had_errors {
        return (EncodingKind::Other(encoding_rs::EUC_KR), 0);
    }

    (EncodingKind::Utf8, 0)
}

/// Detect dominant line ending ("\r\n" vs "\n") from the sample slice.
fn detect_line_ending(sample: &[u8], encoding: EncodingKind, bom_len: u64) -> String {
    let start = (bom_len as usize).min(sample.len());
    let data = &sample[start..];
    if encoding.is_utf16() {
        let mut crlf = 0usize;
        let mut lf = 0usize;
        let mut prev_cr = false;
        for chunk in data.chunks_exact(2) {
            let unit = match encoding {
                EncodingKind::Utf16Le => u16::from_le_bytes([chunk[0], chunk[1]]),
                _ => u16::from_be_bytes([chunk[0], chunk[1]]),
            };
            if unit == 0x000A {
                if prev_cr {
                    crlf += 1;
                } else {
                    lf += 1;
                }
                prev_cr = false;
            } else {
                prev_cr = unit == 0x000D;
            }
            if crlf + lf >= 32 {
                break;
            }
        }
        return if crlf > lf { "\r\n" } else { "\n" }.to_string();
    }

    let mut crlf = 0usize;
    let mut lf = 0usize;
    for pos in memchr_iter(b'\n', data) {
        if pos > 0 && data[pos - 1] == b'\r' {
            crlf += 1;
        } else {
            lf += 1;
        }
        if crlf + lf >= 32 {
            break;
        }
    }
    if crlf > lf {
        "\r\n".to_string()
    } else {
        "\n".to_string()
    }
}

/// Build a sparse line-offset checkpoint index over the file using SIMD `memchr`.
fn build_checkpoint_index(
    path: &str,
    encoding: EncodingKind,
    bom_len: u64,
) -> Result<(Vec<u64>, usize, u64), String> {
    let mut file = File::open(path).map_err(|e| format!("Failed to open file: {}", e))?;
    let file_size = file
        .metadata()
        .map_err(|e| format!("Failed to read metadata: {}", e))?
        .len();

    let start_offset = bom_len.min(file_size);
    file.seek(SeekFrom::Start(start_offset))
        .map_err(|e| format!("Failed to seek file: {}", e))?;

    let mut checkpoints = Vec::with_capacity((file_size as usize / (64 * 64)).max(16));
    checkpoints.push(start_offset);

    let mut buf = vec![0u8; IO_BUFFER_SIZE];
    let mut abs_pos = start_offset;
    let mut line_idx: usize = 0;

    if encoding.is_utf16() {
        let mut leftover: Option<u8> = None;
        loop {
            let n = file
                .read(&mut buf)
                .map_err(|e| format!("Failed to read file during indexing: {}", e))?;
            if n == 0 {
                break;
            }
            let mut i = 0usize;
            if let Some(prev) = leftover.take() {
                let b0 = prev;
                let b1 = buf[0];
                let unit = match encoding {
                    EncodingKind::Utf16Le => u16::from_le_bytes([b0, b1]),
                    _ => u16::from_be_bytes([b0, b1]),
                };
                if unit == 0x000A {
                    line_idx += 1;
                    if line_idx % CHECKPOINT_STRIDE == 0 {
                        checkpoints.push(abs_pos + 1);
                    }
                }
                i = 1;
            }
            while i + 1 < n {
                let unit = match encoding {
                    EncodingKind::Utf16Le => u16::from_le_bytes([buf[i], buf[i + 1]]),
                    _ => u16::from_be_bytes([buf[i], buf[i + 1]]),
                };
                if unit == 0x000A {
                    line_idx += 1;
                    if line_idx % CHECKPOINT_STRIDE == 0 {
                        checkpoints.push(abs_pos + (i as u64) + 2);
                    }
                }
                i += 2;
            }
            if i < n {
                leftover = Some(buf[i]);
            }
            abs_pos += n as u64;
        }
    } else {
        loop {
            let n = file
                .read(&mut buf)
                .map_err(|e| format!("Failed to read file during indexing: {}", e))?;
            if n == 0 {
                break;
            }
            let slice = &buf[..n];
            for pos in memchr_iter(b'\n', slice) {
                line_idx += 1;
                if line_idx % CHECKPOINT_STRIDE == 0 {
                    checkpoints.push(abs_pos + (pos as u64) + 1);
                }
            }
            abs_pos += n as u64;
        }
    }

    let total_lines = line_idx + 1;
    Ok((checkpoints, total_lines, file_size))
}

impl LargeTextSession {
    fn open(path: String, encoding_override: Option<String>) -> Result<Self, String> {
        let mut file = File::open(&path).map_err(|e| format!("Failed to open file: {}", e))?;
        let mut sample = vec![0u8; 65536];
        let n = file
            .read(&mut sample)
            .map_err(|e| format!("Failed to read sample: {}", e))?;
        sample.truncate(n);
        drop(file);

        let (encoding, bom_len) = detect_encoding(&sample, encoding_override.as_deref());
        let line_ending = detect_line_ending(&sample, encoding, bom_len);
        let (checkpoints, base_total_lines, file_size) =
            build_checkpoint_index(&path, encoding, bom_len)?;

        let runs = vec![LineRun::Original {
            start_line: 0,
            count: base_total_lines,
        }];

        Ok(Self {
            path,
            file_size,
            encoding,
            bom_len,
            line_ending,
            checkpoints,
            base_total_lines,
            runs,
            total_lines: base_total_lines,
            is_dirty: false,
            undo_stack: Vec::new(),
            redo_stack: Vec::new(),
        })
    }

    fn meta(&self, session_id: &str, open_ms: u64) -> LargeTextMeta {
        LargeTextMeta {
            session_id: session_id.to_string(),
            path: self.path.clone(),
            file_size: self.file_size,
            total_lines: self.total_lines,
            encoding: self.encoding.display_name(),
            line_ending: self.line_ending.clone(),
            is_dirty: self.is_dirty,
            can_undo: !self.undo_stack.is_empty(),
            can_redo: !self.redo_stack.is_empty(),
            open_ms,
        }
    }

    /// Read a single UTF-16 or byte-oriented raw line from a BufReader, returning:
    /// (line_bytes_without_crlf, bytes_consumed_including_newline, hit_eof_without_bytes)
    fn read_raw_line_from_reader(
        reader: &mut BufReader<File>,
        encoding: EncodingKind,
        out_buf: &mut Vec<u8>,
    ) -> Result<(usize, bool), String> {
        out_buf.clear();
        if encoding.is_utf16() {
            let mut consumed = 0usize;
            let mut pair = [0u8; 2];
            loop {
                let mut read_so_far = 0;
                while read_so_far < 2 {
                    let n = reader
                        .read(&mut pair[read_so_far..])
                        .map_err(|e| format!("Read error: {}", e))?;
                    if n == 0 {
                        if read_so_far > 0 {
                            out_buf.extend_from_slice(&pair[..read_so_far]);
                            consumed += read_so_far;
                        }
                        return Ok((consumed, consumed == 0));
                    }
                    read_so_far += n;
                }
                consumed += 2;
                let unit = match encoding {
                    EncodingKind::Utf16Le => u16::from_le_bytes(pair),
                    _ => u16::from_be_bytes(pair),
                };
                if unit == 0x000A {
                    // Strip preceding CR if present
                    if out_buf.len() >= 2 {
                        let last_pair = [out_buf[out_buf.len() - 2], out_buf[out_buf.len() - 1]];
                        let prev = match encoding {
                            EncodingKind::Utf16Le => u16::from_le_bytes(last_pair),
                            _ => u16::from_be_bytes(last_pair),
                        };
                        if prev == 0x000D {
                            out_buf.truncate(out_buf.len() - 2);
                        }
                    }
                    return Ok((consumed, false));
                }
                out_buf.extend_from_slice(&pair);
            }
        } else {
            let mut consumed = 0usize;
            loop {
                let avail = reader
                    .fill_buf()
                    .map_err(|e| format!("Read error: {}", e))?;
                if avail.is_empty() {
                    return Ok((consumed, consumed == 0));
                }
                if let Some(pos) = memchr::memchr(b'\n', avail) {
                    out_buf.extend_from_slice(&avail[..pos]);
                    let take = pos + 1;
                    reader.consume(take);
                    consumed += take;
                    if out_buf.last() == Some(&b'\r') {
                        out_buf.pop();
                    }
                    return Ok((consumed, false));
                } else {
                    let len = avail.len();
                    out_buf.extend_from_slice(avail);
                    reader.consume(len);
                    consumed += len;
                }
            }
        }
    }

    /// Seek a BufReader to the exact byte offset of `base_line` using the sparse checkpoint index.
    fn seek_to_base_line(&self, reader: &mut BufReader<File>, base_line: usize) -> Result<u64, String> {
        let clamped = base_line.min(self.base_total_lines.saturating_sub(1));
        let cp_idx = (clamped / CHECKPOINT_STRIDE).min(self.checkpoints.len().saturating_sub(1));
        let mut cur_line = cp_idx * CHECKPOINT_STRIDE;
        let mut cur_offset = self.checkpoints[cp_idx];

        reader
            .seek(SeekFrom::Start(cur_offset))
            .map_err(|e| format!("Seek error: {}", e))?;

        let mut scratch = Vec::with_capacity(256);
        while cur_line < clamped {
            let (consumed, eof) =
                Self::read_raw_line_from_reader(reader, self.encoding, &mut scratch)?;
            cur_offset += consumed as u64;
            cur_line += 1;
            if eof {
                break;
            }
        }
        Ok(cur_offset)
    }

    /// Read `count` consecutive lines from the base file starting at `base_start`.
    fn read_base_lines(&self, base_start: usize, count: usize) -> Result<Vec<String>, String> {
        if count == 0 || base_start >= self.base_total_lines {
            return Ok(Vec::new());
        }
        let actual_count = count.min(self.base_total_lines - base_start);
        let file = File::open(&self.path).map_err(|e| format!("Failed to open file: {}", e))?;
        let mut reader = BufReader::with_capacity(64 * 1024, file);
        self.seek_to_base_line(&mut reader, base_start)?;

        let mut result = Vec::with_capacity(actual_count);
        let mut raw_buf = Vec::with_capacity(256);
        for _ in 0..actual_count {
            let (_consumed, eof) =
                Self::read_raw_line_from_reader(&mut reader, self.encoding, &mut raw_buf)?;
            if eof && raw_buf.is_empty() {
                result.push(String::new());
            } else {
                result.push(self.encoding.decode_line(&raw_buf));
            }
        }
        Ok(result)
    }

    /// Fetch only the requested visible range `[start_line .. start_line + count)`.
    fn get_lines(&self, start_line: usize, count: usize) -> Result<LargeTextLinesResponse, String> {
        if start_line >= self.total_lines || count == 0 {
            return Ok(LargeTextLinesResponse {
                start_line,
                total_lines: self.total_lines,
                lines: Vec::new(),
            });
        }

        let end_line = (start_line + count).min(self.total_lines);
        let mut out = Vec::with_capacity(end_line - start_line);
        let mut cur_logical = 0usize;

        for run in &self.runs {
            let run_len = run.len();
            let run_end = cur_logical + run_len;

            if run_end <= start_line {
                cur_logical = run_end;
                continue;
            }
            if cur_logical >= end_line {
                break;
            }

            let slice_start = start_line.saturating_sub(cur_logical);
            let slice_end = (end_line - cur_logical).min(run_len);
            let slice_len = slice_end - slice_start;

            match run {
                LineRun::Original {
                    start_line: base_start,
                    ..
                } => {
                    let texts = self.read_base_lines(base_start + slice_start, slice_len)?;
                    for (i, text) in texts.into_iter().enumerate() {
                        out.push(LargeTextLine {
                            line_number: cur_logical + slice_start + i + 1,
                            text,
                            modified: false,
                        });
                    }
                }
                LineRun::Modified(lines) => {
                    for i in slice_start..slice_end {
                        out.push(LargeTextLine {
                            line_number: cur_logical + i + 1,
                            text: lines[i].clone(),
                            modified: true,
                        });
                    }
                }
            }

            cur_logical = run_end;
        }

        Ok(LargeTextLinesResponse {
            start_line,
            total_lines: self.total_lines,
            lines: out,
        })
    }

    /// Merge adjacent compatible runs to keep `runs` compact.
    fn normalize_runs(runs: Vec<LineRun>) -> Vec<LineRun> {
        let mut merged: Vec<LineRun> = Vec::with_capacity(runs.len());
        for run in runs {
            if run.len() == 0 {
                continue;
            }
            match (merged.last_mut(), run) {
                (
                    Some(LineRun::Original {
                        start_line: s1,
                        count: c1,
                    }),
                    LineRun::Original {
                        start_line: s2,
                        count: c2,
                    },
                ) if *s1 + *c1 == s2 => {
                    *c1 += c2;
                }
                (Some(LineRun::Modified(v1)), LineRun::Modified(mut v2)) => {
                    v1.append(&mut v2);
                }
                (_, r) => merged.push(r),
            }
        }
        if merged.is_empty() {
            merged.push(LineRun::Modified(vec![String::new()]));
        }
        merged
    }

    /// Replace `delete_count` lines starting at `start_line` with `new_lines`.
    fn replace_lines(
        &mut self,
        start_line: usize,
        delete_count: usize,
        new_lines: Vec<String>,
    ) -> Result<LargeTextEditResult, String> {
        let start = start_line.min(self.total_lines);
        let del = delete_count.min(self.total_lines.saturating_sub(start));
        let del_end = start + del;

        let runs_before = self.runs.clone();
        let total_lines_before = self.total_lines;

        let mut next_runs: Vec<LineRun> = Vec::with_capacity(self.runs.len() + 2);
        let mut inserted = false;
        let mut cur = 0usize;

        for run in &self.runs {
            let rlen = run.len();
            let rend = cur + rlen;

            // Entirely before edit range
            if rend <= start {
                next_runs.push(run.clone());
                cur = rend;
                continue;
            }

            // Entirely after edit range
            if cur >= del_end {
                if !inserted {
                    if !new_lines.is_empty() {
                        next_runs.push(LineRun::Modified(new_lines.clone()));
                    }
                    inserted = true;
                }
                next_runs.push(run.clone());
                cur = rend;
                continue;
            }

            // Left prefix before `start`
            if cur < start {
                let left_len = start - cur;
                match run {
                    LineRun::Original {
                        start_line: bs, ..
                    } => {
                        next_runs.push(LineRun::Original {
                            start_line: *bs,
                            count: left_len,
                        });
                    }
                    LineRun::Modified(v) => {
                        next_runs.push(LineRun::Modified(v[..left_len].to_vec()));
                    }
                }
            }

            // Insert replacement once
            if !inserted {
                if !new_lines.is_empty() {
                    next_runs.push(LineRun::Modified(new_lines.clone()));
                }
                inserted = true;
            }

            // Right suffix after `del_end`
            if rend > del_end {
                let right_offset = del_end - cur;
                let right_len = rend - del_end;
                match run {
                    LineRun::Original {
                        start_line: bs, ..
                    } => {
                        next_runs.push(LineRun::Original {
                            start_line: *bs + right_offset,
                            count: right_len,
                        });
                    }
                    LineRun::Modified(v) => {
                        next_runs.push(LineRun::Modified(v[right_offset..].to_vec()));
                    }
                }
            }

            cur = rend;
        }

        if !inserted && !new_lines.is_empty() {
            next_runs.push(LineRun::Modified(new_lines));
        }

        let normalized = Self::normalize_runs(next_runs);
        let new_total: usize = normalized.iter().map(|r| r.len()).sum();
        let focus_after = start.min(new_total.saturating_sub(1));

        self.undo_stack.push(UndoEntry {
            runs_before,
            total_lines_before,
            focus_line_before: start.min(total_lines_before.saturating_sub(1)),
            runs_after: normalized.clone(),
            total_lines_after: new_total,
            focus_line_after: focus_after,
        });
        if self.undo_stack.len() > MAX_UNDO_HISTORY {
            self.undo_stack.remove(0);
        }
        self.redo_stack.clear();

        self.runs = normalized;
        self.total_lines = new_total;
        self.is_dirty = true;

        Ok(LargeTextEditResult {
            total_lines: self.total_lines,
            is_dirty: self.is_dirty,
            can_undo: !self.undo_stack.is_empty(),
            can_redo: !self.redo_stack.is_empty(),
            focus_line: focus_after,
        })
    }

    fn undo(&mut self) -> Result<LargeTextEditResult, String> {
        let Some(entry) = self.undo_stack.pop() else {
            return Ok(LargeTextEditResult {
                total_lines: self.total_lines,
                is_dirty: self.is_dirty,
                can_undo: false,
                can_redo: !self.redo_stack.is_empty(),
                focus_line: 0,
            });
        };
        self.runs = entry.runs_before.clone();
        self.total_lines = entry.total_lines_before;
        self.is_dirty = !self.undo_stack.is_empty();
        let focus = entry.focus_line_before;
        self.redo_stack.push(entry);

        Ok(LargeTextEditResult {
            total_lines: self.total_lines,
            is_dirty: self.is_dirty,
            can_undo: !self.undo_stack.is_empty(),
            can_redo: !self.redo_stack.is_empty(),
            focus_line: focus,
        })
    }

    fn redo(&mut self) -> Result<LargeTextEditResult, String> {
        let Some(entry) = self.redo_stack.pop() else {
            return Ok(LargeTextEditResult {
                total_lines: self.total_lines,
                is_dirty: self.is_dirty,
                can_undo: !self.undo_stack.is_empty(),
                can_redo: false,
                focus_line: 0,
            });
        };
        self.runs = entry.runs_after.clone();
        self.total_lines = entry.total_lines_after;
        self.is_dirty = true;
        let focus = entry.focus_line_after;
        self.undo_stack.push(entry);

        Ok(LargeTextEditResult {
            total_lines: self.total_lines,
            is_dirty: self.is_dirty,
            can_undo: !self.undo_stack.is_empty(),
            can_redo: !self.redo_stack.is_empty(),
            focus_line: focus,
        })
    }

    /// Fast streaming search across the entire logical document.
    fn search(
        &self,
        query: &str,
        case_sensitive: bool,
        max_matches: usize,
    ) -> Result<LargeSearchResult, String> {
        let started = Instant::now();
        if query.is_empty() {
            return Ok(LargeSearchResult {
                matches: Vec::new(),
                total_found: 0,
                truncated: false,
                elapsed_ms: 0,
            });
        }

        let cap = max_matches.max(1);
        let query_chars = query.chars().count();
        let needle_lower = if case_sensitive {
            String::new()
        } else {
            query.to_lowercase()
        };
        let is_ascii_query = query.is_ascii();
        let ascii_first_lower = if is_ascii_query {
            query.as_bytes()[0].to_ascii_lowercase()
        } else {
            0
        };
        let ascii_first_upper = if is_ascii_query {
            query.as_bytes()[0].to_ascii_uppercase()
        } else {
            0
        };

        let mut matches: Vec<LargeSearchMatch> = Vec::new();
        let mut total_found = 0usize;
        let mut truncated = false;
        let mut logical_line = 0usize;

        let mut file_reader: Option<BufReader<File>> = None;
        let mut raw_buf = Vec::with_capacity(512);

        let scan_line = |line_text: &str,
                         line_idx: usize,
                         matches: &mut Vec<LargeSearchMatch>,
                         total_found: &mut usize,
                         truncated: &mut bool| {
            if case_sensitive {
                let mut offset = 0usize;
                while let Some(pos) = line_text[offset..].find(query) {
                    let byte_idx = offset + pos;
                    *total_found += 1;
                    if matches.len() < cap {
                        let col = line_text[..byte_idx].chars().count();
                        matches.push(LargeSearchMatch {
                            line: line_idx,
                            col,
                            len: query_chars,
                        });
                    } else {
                        *truncated = true;
                    }
                    offset = byte_idx + query.len();
                }
            } else if is_ascii_query && line_text.is_ascii() {
                // Ultra-fast ASCII case-insensitive scan (no per-line allocation!)
                let hay = line_text.as_bytes();
                let q = query.as_bytes();
                let qlen = q.len();
                if hay.len() >= qlen {
                    let mut i = 0usize;
                    let limit = hay.len() - qlen;
                    while i <= limit {
                        let b = hay[i];
                        if (b == ascii_first_lower || b == ascii_first_upper)
                            && hay[i..i + qlen].eq_ignore_ascii_case(q)
                        {
                            *total_found += 1;
                            if matches.len() < cap {
                                matches.push(LargeSearchMatch {
                                    line: line_idx,
                                    col: i,
                                    len: qlen,
                                });
                            } else {
                                *truncated = true;
                            }
                            i += qlen;
                        } else {
                            i += 1;
                        }
                    }
                }
            } else {
                let lower = line_text.to_lowercase();
                let mut offset = 0usize;
                while let Some(pos) = lower[offset..].find(&needle_lower) {
                    let byte_idx = offset + pos;
                    *total_found += 1;
                    if matches.len() < cap {
                        let col = lower[..byte_idx].chars().count();
                        matches.push(LargeSearchMatch {
                            line: line_idx,
                            col,
                            len: query_chars,
                        });
                    } else {
                        *truncated = true;
                    }
                    offset = byte_idx + needle_lower.len();
                }
            }
        };

        for run in &self.runs {
            match run {
                LineRun::Original { start_line, count } => {
                    if *count == 0 {
                        continue;
                    }
                    if file_reader.is_none() {
                        let f = File::open(&self.path)
                            .map_err(|e| format!("Failed to open file for search: {}", e))?;
                        file_reader = Some(BufReader::with_capacity(IO_BUFFER_SIZE, f));
                    }
                    let reader = file_reader.as_mut().unwrap();
                    self.seek_to_base_line(reader, *start_line)?;

                    for _ in 0..*count {
                        let (_consumed, eof) = Self::read_raw_line_from_reader(
                            reader,
                            self.encoding,
                            &mut raw_buf,
                        )?;
                        if !(eof && raw_buf.is_empty()) {
                            // Fast path for UTF-8/UTF-8-BOM: avoid allocation if valid UTF-8
                            if matches!(self.encoding, EncodingKind::Utf8 | EncodingKind::Utf8Bom) {
                                if let Ok(s) = std::str::from_utf8(&raw_buf) {
                                    scan_line(
                                        s,
                                        logical_line,
                                        &mut matches,
                                        &mut total_found,
                                        &mut truncated,
                                    );
                                } else {
                                    let s = String::from_utf8_lossy(&raw_buf);
                                    scan_line(
                                        &s,
                                        logical_line,
                                        &mut matches,
                                        &mut total_found,
                                        &mut truncated,
                                    );
                                }
                            } else {
                                let s = self.encoding.decode_line(&raw_buf);
                                scan_line(
                                    &s,
                                    logical_line,
                                    &mut matches,
                                    &mut total_found,
                                    &mut truncated,
                                );
                            }
                        }
                        logical_line += 1;
                    }
                }
                LineRun::Modified(lines) => {
                    for line in lines {
                        scan_line(
                            line,
                            logical_line,
                            &mut matches,
                            &mut total_found,
                            &mut truncated,
                        );
                        logical_line += 1;
                    }
                }
            }
        }

        Ok(LargeSearchResult {
            matches,
            total_found,
            truncated,
            elapsed_ms: started.elapsed().as_millis() as u64,
        })
    }

    /// Replace all occurrences across the document, keeping untouched lines as `Original` runs.
    fn replace_all(
        &mut self,
        query: &str,
        replacement: &str,
        case_sensitive: bool,
    ) -> Result<LargeReplaceAllResult, String> {
        let started = Instant::now();
        if query.is_empty() {
            return Ok(LargeReplaceAllResult {
                replaced_count: 0,
                total_lines: self.total_lines,
                is_dirty: self.is_dirty,
                can_undo: !self.undo_stack.is_empty(),
                can_redo: !self.redo_stack.is_empty(),
                elapsed_ms: 0,
            });
        }

        let runs_before = self.runs.clone();
        let total_lines_before = self.total_lines;
        let mut next_runs: Vec<LineRun> = Vec::new();
        let mut replaced_count = 0usize;

        let needle_lower = if case_sensitive {
            String::new()
        } else {
            query.to_lowercase()
        };

        let replace_in_line = |line: &str| -> Option<(String, usize)> {
            if case_sensitive {
                if !line.contains(query) {
                    return None;
                }
                let mut count = 0usize;
                let mut out = String::with_capacity(line.len());
                let mut last = 0usize;
                while let Some(pos) = line[last..].find(query) {
                    let abs = last + pos;
                    out.push_str(&line[last..abs]);
                    out.push_str(replacement);
                    last = abs + query.len();
                    count += 1;
                }
                out.push_str(&line[last..]);
                Some((out, count))
            } else {
                let lower = line.to_lowercase();
                if !lower.contains(&needle_lower) {
                    return None;
                }
                // Map char indices safely for case-insensitive replacement
                let line_chars: Vec<char> = line.chars().collect();
                let lower_chars: Vec<char> = lower.chars().collect();
                let q_chars: Vec<char> = needle_lower.chars().collect();
                if line_chars.len() != lower_chars.len() {
                    // Fallback to lowercase replacement if Unicode case folding changes length
                    let mut count = 0usize;
                    let mut out = String::with_capacity(line.len());
                    let mut last = 0usize;
                    while let Some(pos) = lower[last..].find(&needle_lower) {
                        let abs = last + pos;
                        out.push_str(&lower[last..abs]);
                        out.push_str(replacement);
                        last = abs + needle_lower.len();
                        count += 1;
                    }
                    out.push_str(&lower[last..]);
                    return Some((out, count));
                }
                let qlen = q_chars.len();
                let mut out = String::with_capacity(line.len());
                let mut i = 0usize;
                let mut count = 0usize;
                while i < line_chars.len() {
                    if i + qlen <= lower_chars.len() && lower_chars[i..i + qlen] == q_chars[..] {
                        out.push_str(replacement);
                        i += qlen;
                        count += 1;
                    } else {
                        out.push(line_chars[i]);
                        i += 1;
                    }
                }
                if count > 0 {
                    Some((out, count))
                } else {
                    None
                }
            }
        };

        let mut file_reader: Option<BufReader<File>> = None;
        let mut raw_buf = Vec::with_capacity(512);

        for run in &self.runs {
            match run {
                LineRun::Original { start_line, count } => {
                    if *count == 0 {
                        continue;
                    }
                    if file_reader.is_none() {
                        let f = File::open(&self.path)
                            .map_err(|e| format!("Failed to open file: {}", e))?;
                        file_reader = Some(BufReader::with_capacity(IO_BUFFER_SIZE, f));
                    }
                    let reader = file_reader.as_mut().unwrap();
                    self.seek_to_base_line(reader, *start_line)?;

                    let mut orig_run_start = *start_line;
                    let mut orig_run_count = 0usize;

                    for i in 0..*count {
                        let (_consumed, eof) = Self::read_raw_line_from_reader(
                            reader,
                            self.encoding,
                            &mut raw_buf,
                        )?;
                        let text = if eof && raw_buf.is_empty() {
                            String::new()
                        } else {
                            self.encoding.decode_line(&raw_buf)
                        };

                        if let Some((new_text, cnt)) = replace_in_line(&text) {
                            if orig_run_count > 0 {
                                next_runs.push(LineRun::Original {
                                    start_line: orig_run_start,
                                    count: orig_run_count,
                                });
                                orig_run_count = 0;
                            }
                            let split_lines: Vec<String> =
                                new_text.split('\n').map(|s| s.trim_end_matches('\r').to_string()).collect();
                            next_runs.push(LineRun::Modified(split_lines));
                            replaced_count += cnt;
                            orig_run_start = *start_line + i + 1;
                        } else {
                            if orig_run_count == 0 {
                                orig_run_start = *start_line + i;
                            }
                            orig_run_count += 1;
                        }
                    }

                    if orig_run_count > 0 {
                        next_runs.push(LineRun::Original {
                            start_line: orig_run_start,
                            count: orig_run_count,
                        });
                    }
                }
                LineRun::Modified(lines) => {
                    let mut out_lines = Vec::with_capacity(lines.len());
                    for line in lines {
                        if let Some((new_text, cnt)) = replace_in_line(line) {
                            replaced_count += cnt;
                            for part in new_text.split('\n') {
                                out_lines.push(part.trim_end_matches('\r').to_string());
                            }
                        } else {
                            out_lines.push(line.clone());
                        }
                    }
                    next_runs.push(LineRun::Modified(out_lines));
                }
            }
        }

        if replaced_count > 0 {
            let normalized = Self::normalize_runs(next_runs);
            let new_total: usize = normalized.iter().map(|r| r.len()).sum();
            self.undo_stack.push(UndoEntry {
                runs_before,
                total_lines_before,
                focus_line_before: 0,
                runs_after: normalized.clone(),
                total_lines_after: new_total,
                focus_line_after: 0,
            });
            if self.undo_stack.len() > MAX_UNDO_HISTORY {
                self.undo_stack.remove(0);
            }
            self.redo_stack.clear();
            self.runs = normalized;
            self.total_lines = new_total;
            self.is_dirty = true;
        }

        Ok(LargeReplaceAllResult {
            replaced_count,
            total_lines: self.total_lines,
            is_dirty: self.is_dirty,
            can_undo: !self.undo_stack.is_empty(),
            can_redo: !self.redo_stack.is_empty(),
            elapsed_ms: started.elapsed().as_millis() as u64,
        })
    }

    /// Stream-save the document to a temp file and atomically replace the original,
    /// then re-index the saved file.
    fn save(&mut self, encoding_override: Option<String>) -> Result<(), String> {
        let target_encoding = match encoding_override.as_deref() {
            Some(enc) => EncodingKind::from_label(enc),
            None => self.encoding,
        };
        let same_encoding = target_encoding == self.encoding;

        let target_path = Path::new(&self.path);
        let parent = target_path.parent().unwrap_or_else(|| Path::new("."));
        let file_name = target_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("file");
        let tmp_path = parent.join(format!(
            ".{}.mhfiles_tmp_{}",
            file_name,
            std::process::id()
        ));

        let write_result = (|| -> Result<(), String> {
            let out_file = File::create(&tmp_path)
                .map_err(|e| format!("Failed to create temp file: {}", e))?;
            let mut writer = BufWriter::with_capacity(IO_BUFFER_SIZE, out_file);

            // Write BOM if target encoding requires one
            let bom = target_encoding.bom_bytes();
            if !bom.is_empty() {
                writer
                    .write_all(bom)
                    .map_err(|e| format!("Failed to write BOM: {}", e))?;
            }

            let encoded_nl = target_encoding.encode_str(&self.line_ending);
            let mut src_reader: Option<BufReader<File>> = None;
            let mut raw_buf = Vec::with_capacity(512);
            let mut lines_written = 0usize;

            for run in &self.runs {
                match run {
                    LineRun::Original { start_line, count } => {
                        if *count == 0 {
                            continue;
                        }
                        if src_reader.is_none() {
                            let f = File::open(&self.path)
                                .map_err(|e| format!("Failed to open source file: {}", e))?;
                            src_reader = Some(BufReader::with_capacity(IO_BUFFER_SIZE, f));
                        }
                        let reader = src_reader.as_mut().unwrap();
                        self.seek_to_base_line(reader, *start_line)?;

                        if same_encoding && *count > 1 {
                            // Fast path: stream raw bytes for lines [start_line .. start_line + count - 1)
                            // and then handle the last line cleanly to preserve exact line ending boundaries.
                            for i in 0..*count {
                                let is_last_in_doc = lines_written + 1 == self.total_lines;
                                let (_consumed, eof) = Self::read_raw_line_from_reader(
                                    reader,
                                    self.encoding,
                                    &mut raw_buf,
                                )?;
                                if !(eof && raw_buf.is_empty()) {
                                    writer
                                        .write_all(&raw_buf)
                                        .map_err(|e| format!("Write error: {}", e))?;
                                }
                                if !is_last_in_doc {
                                    writer
                                        .write_all(&encoded_nl)
                                        .map_err(|e| format!("Write error: {}", e))?;
                                }
                                lines_written += 1;
                                let _ = i;
                            }
                        } else {
                            for _ in 0..*count {
                                let is_last_in_doc = lines_written + 1 == self.total_lines;
                                let (_consumed, eof) = Self::read_raw_line_from_reader(
                                    reader,
                                    self.encoding,
                                    &mut raw_buf,
                                )?;
                                if !(eof && raw_buf.is_empty()) {
                                    if same_encoding {
                                        writer
                                            .write_all(&raw_buf)
                                            .map_err(|e| format!("Write error: {}", e))?;
                                    } else {
                                        let decoded = self.encoding.decode_line(&raw_buf);
                                        let encoded = target_encoding.encode_str(&decoded);
                                        writer
                                            .write_all(&encoded)
                                            .map_err(|e| format!("Write error: {}", e))?;
                                    }
                                }
                                if !is_last_in_doc {
                                    writer
                                        .write_all(&encoded_nl)
                                        .map_err(|e| format!("Write error: {}", e))?;
                                }
                                lines_written += 1;
                            }
                        }
                    }
                    LineRun::Modified(lines) => {
                        for line in lines {
                            let is_last_in_doc = lines_written + 1 == self.total_lines;
                            let encoded = target_encoding.encode_str(line);
                            writer
                                .write_all(&encoded)
                                .map_err(|e| format!("Write error: {}", e))?;
                            if !is_last_in_doc {
                                writer
                                    .write_all(&encoded_nl)
                                    .map_err(|e| format!("Write error: {}", e))?;
                            }
                            lines_written += 1;
                        }
                    }
                }
            }

            writer
                .flush()
                .map_err(|e| format!("Failed to flush output: {}", e))?;
            Ok(())
        })();

        if let Err(e) = write_result {
            let _ = fs::remove_file(&tmp_path);
            return Err(e);
        }

        // Atomically replace target file on Windows (rename fails if target exists in some cases;
        // fallback to remove+rename if needed).
        if let Err(_rename_err) = fs::rename(&tmp_path, target_path) {
            if target_path.exists() {
                fs::remove_file(target_path)
                    .map_err(|e| format!("Failed to replace target file: {}", e))?;
            }
            fs::rename(&tmp_path, target_path)
                .map_err(|e| format!("Failed to move saved file into place: {}", e))?;
        }

        // Re-index the newly saved file
        let new_bom_len = target_encoding.bom_bytes().len() as u64;
        let (checkpoints, base_total_lines, file_size) =
            build_checkpoint_index(&self.path, target_encoding, new_bom_len)?;

        self.encoding = target_encoding;
        self.bom_len = new_bom_len;
        self.file_size = file_size;
        self.checkpoints = checkpoints;
        self.base_total_lines = base_total_lines;
        self.runs = vec![LineRun::Original {
            start_line: 0,
            count: base_total_lines,
        }];
        self.total_lines = base_total_lines;
        self.is_dirty = false;
        self.undo_stack.clear();
        self.redo_stack.clear();

        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn temp_test_file(name: &str) -> PathBuf {
        let mut p = std::env::temp_dir();
        p.push(format!("mhfiles_lt_test_{}_{}", std::process::id(), name));
        p
    }

    #[test]
    fn test_open_read_edit_undo_redo_search_save() {
        let path = temp_test_file("basic.txt");
        let mut content = String::new();
        for i in 1..=500 {
            content.push_str(&format!("Line {:04} hello world token_{}\r\n", i, i));
        }
        fs::write(&path, content.as_bytes()).unwrap();

        let mgr = LargeTextManager::new();
        let meta = mgr
            .open(path.to_string_lossy().to_string(), None)
            .unwrap();
        assert_eq!(meta.total_lines, 501); // 500 lines + trailing empty line
        assert_eq!(meta.encoding, "UTF-8");
        assert_eq!(meta.line_ending, "\r\n");

        // Read viewport in middle (around line 250)
        let page = mgr.get_lines(&meta.session_id, 249, 5).unwrap();
        assert_eq!(page.lines.len(), 5);
        assert_eq!(page.lines[0].line_number, 250);
        assert_eq!(page.lines[0].text, "Line 0250 hello world token_250");
        assert!(!page.lines[0].modified);

        // Edit line 249 (split into 2 lines)
        let edit_res = mgr
            .replace_lines(
                &meta.session_id,
                249,
                1,
                vec![
                    "EDITED LINE 250 A".to_string(),
                    "INSERTED LINE 251 B".to_string(),
                ],
            )
            .unwrap();
        assert_eq!(edit_res.total_lines, 502);
        assert!(edit_res.is_dirty);
        assert!(edit_res.can_undo);

        let page2 = mgr.get_lines(&meta.session_id, 248, 4).unwrap();
        assert_eq!(page2.lines[0].text, "Line 0249 hello world token_249");
        assert_eq!(page2.lines[1].text, "EDITED LINE 250 A");
        assert!(page2.lines[1].modified);
        assert_eq!(page2.lines[2].text, "INSERTED LINE 251 B");
        assert_eq!(page2.lines[3].text, "Line 0251 hello world token_251");

        // Search
        let search_res = mgr.search(&meta.session_id, "EDITED LINE", false, 100).unwrap();
        assert_eq!(search_res.total_found, 1);
        assert_eq!(search_res.matches[0].line, 249);

        // Undo & Redo
        let undo_res = mgr.undo(&meta.session_id).unwrap();
        assert_eq!(undo_res.total_lines, 501);
        assert!(!undo_res.is_dirty);
        assert!(undo_res.can_redo);

        let redo_res = mgr.redo(&meta.session_id).unwrap();
        assert_eq!(redo_res.total_lines, 502);
        assert!(redo_res.is_dirty);

        // Save and reload
        let saved_meta = mgr.save(&meta.session_id, None).unwrap();
        assert_eq!(saved_meta.total_lines, 502);
        assert!(!saved_meta.is_dirty);

        let verify_page = mgr.get_lines(&meta.session_id, 249, 2).unwrap();
        assert_eq!(verify_page.lines[0].text, "EDITED LINE 250 A");
        assert_eq!(verify_page.lines[1].text, "INSERTED LINE 251 B");
        assert!(!verify_page.lines[0].modified);

        mgr.close(&meta.session_id);
        let _ = fs::remove_file(&path);
    }

    #[test]
    fn test_real_100mb_file_if_present() {
        let sample = Path::new("..\\test_100mb_random.txt");
        if !sample.exists() {
            return;
        }
        let mgr = LargeTextManager::new();
        let meta = mgr
            .open(sample.to_string_lossy().to_string(), None)
            .unwrap();
        println!(
            "[100MB Benchmark] opened {} bytes, {} lines in {} ms",
            meta.file_size, meta.total_lines, meta.open_ms
        );
        assert!(meta.total_lines > 100_000);

        let t_read = Instant::now();
        let mid = meta.total_lines / 2;
        let page = mgr.get_lines(&meta.session_id, mid, 60).unwrap();
        let read_us = t_read.elapsed().as_micros();
        println!(
            "[100MB Benchmark] read 60 lines at line {} in {} us",
            mid, read_us
        );
        assert_eq!(page.lines.len(), 60);

        let search_res = mgr.search(&meta.session_id, "0f6c1", true, 1000).unwrap();
        println!(
            "[100MB Benchmark] searched '0f6c1': {} matches in {} ms",
            search_res.total_found, search_res.elapsed_ms
        );
        assert!(search_res.total_found >= 1);

        mgr.close(&meta.session_id);
    }
}

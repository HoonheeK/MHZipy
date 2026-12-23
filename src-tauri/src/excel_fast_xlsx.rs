use std::collections::HashMap;
use std::io::{BufRead, BufReader};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

/// Fast XML entity unescaper (zero-alloc fast path when no '&' is present).
#[inline]
pub fn unescape_xml(s: &str) -> String {
    if !s.as_bytes().contains(&b'&') {
        return s.to_string();
    }
    let mut out = String::with_capacity(s.len());
    let bytes = s.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'&' {
            if let Some(semi) = memchr::memchr(b';', &bytes[i..]) {
                let entity = &s[i + 1..i + semi];
                match entity {
                    "amp" => out.push('&'),
                    "lt" => out.push('<'),
                    "gt" => out.push('>'),
                    "quot" => out.push('"'),
                    "apos" => out.push('\''),
                    _ if entity.starts_with("#x") || entity.starts_with("#X") => {
                        if let Ok(cp) = u32::from_str_radix(&entity[2..], 16) {
                            if let Some(ch) = char::from_u32(cp) {
                                out.push(ch);
                            }
                        }
                    }
                    _ if entity.starts_with('#') => {
                        if let Ok(cp) = entity[1..].parse::<u32>() {
                            if let Some(ch) = char::from_u32(cp) {
                                out.push(ch);
                            }
                        }
                    }
                    _ => {
                        out.push('&');
                        out.push_str(entity);
                        out.push(';');
                    }
                }
                i += semi + 1;
                continue;
            }
        }
        let ch_start = i;
        i += 1;
        while i < bytes.len() && (bytes[i] & 0xC0) == 0x80 {
            i += 1;
        }
        if let Ok(ch_str) = std::str::from_utf8(&bytes[ch_start..i]) {
            out.push_str(ch_str);
        }
    }
    out
}

/// Extract attribute value from an XML start tag (e.g. `r="A1"` -> `Some("A1")`).
#[inline]
pub fn fast_get_attr<'a>(tag: &'a str, name: &str) -> Option<&'a str> {
    let bytes = tag.as_bytes();
    let nbytes = name.as_bytes();
    let nlen = nbytes.len();
    let mut i = 1usize;
    while i + nlen + 2 < bytes.len() {
        if bytes[i] == b' ' || bytes[i] == b'\t' || bytes[i] == b'\n' || bytes[i] == b'\r' {
            i += 1;
            if i + nlen + 2 <= bytes.len()
                && &bytes[i..i + nlen] == nbytes
                && bytes[i + nlen] == b'='
            {
                let q = bytes[i + nlen + 1];
                if q == b'"' || q == b'\'' {
                    let val_start = i + nlen + 2;
                    if let Some(rel_end) = memchr::memchr(q, &bytes[val_start..]) {
                        return Some(&tag[val_start..val_start + rel_end]);
                    }
                }
            }
        } else {
            i += 1;
        }
    }
    None
}

/// Fast cell ref parser ("AB123" -> (122, 27)).
#[inline]
pub fn fast_parse_cell_ref(r: &str) -> Option<(usize, usize)> {
    let bytes = r.as_bytes();
    let mut col: usize = 0;
    let mut i = 0usize;
    while i < bytes.len() {
        let b = bytes[i];
        if b.is_ascii_uppercase() {
            col = col * 26 + (b - b'A' + 1) as usize;
            i += 1;
        } else if b.is_ascii_lowercase() {
            col = col * 26 + (b - b'a' + 1) as usize;
            i += 1;
        } else {
            break;
        }
    }
    if col == 0 || i >= bytes.len() {
        return None;
    }
    let mut row: usize = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if b.is_ascii_digit() {
            row = row * 10 + (b - b'0') as usize;
            i += 1;
        } else {
            break;
        }
    }
    if row == 0 {
        return None;
    }
    Some((row - 1, col - 1))
}

/// Fast XML chunked token reader: reads text before `<` (if `need_text`), then `<...>`.
struct FastXmlReader<R: BufRead> {
    reader: R,
}

impl<R: BufRead> FastXmlReader<R> {
    fn new(reader: R) -> Self {
        Self { reader }
    }

    /// Read text until next `<` (optionally collecting it into `text_out`), then read `<...>` into `tag_out`.
    #[inline]
    fn next_tag(
        &mut self,
        tag_out: &mut Vec<u8>,
        text_out: Option<&mut Vec<u8>>,
    ) -> std::io::Result<bool> {
        tag_out.clear();
        if let Some(tout) = text_out {
            tout.clear();
            loop {
                let buf = self.reader.fill_buf()?;
                if buf.is_empty() {
                    return Ok(false);
                }
                if let Some(pos) = memchr::memchr(b'<', buf) {
                    if tout.len() + pos <= 1_048_576 {
                        tout.extend_from_slice(&buf[..pos]);
                    }
                    self.reader.consume(pos);
                    break;
                } else {
                    let len = buf.len();
                    if tout.len() + len <= 1_048_576 {
                        tout.extend_from_slice(buf);
                    }
                    self.reader.consume(len);
                }
            }
        } else {
            loop {
                let buf = self.reader.fill_buf()?;
                if buf.is_empty() {
                    return Ok(false);
                }
                if let Some(pos) = memchr::memchr(b'<', buf) {
                    self.reader.consume(pos);
                    break;
                } else {
                    let len = buf.len();
                    self.reader.consume(len);
                }
            }
        }

        // Read `<...>`
        loop {
            let buf = self.reader.fill_buf()?;
            if buf.is_empty() {
                return Ok(!tag_out.is_empty());
            }
            if let Some(pos) = memchr::memchr(b'>', buf) {
                let take = pos + 1;
                if tag_out.len() + take <= 65_536 {
                    tag_out.extend_from_slice(&buf[..take]);
                }
                self.reader.consume(take);
                return Ok(true);
            } else {
                let len = buf.len();
                if tag_out.len() + len <= 65_536 {
                    tag_out.extend_from_slice(buf);
                }
                self.reader.consume(len);
            }
        }
    }
}

/// Stream-parse `xl/sharedStrings.xml` without allocating the full XML string.
pub fn parse_shared_strings_streaming<R: std::io::Read>(read: R) -> Vec<String> {
    let mut xml = FastXmlReader::new(BufReader::with_capacity(256 * 1024, read));
    let mut tag_buf = Vec::with_capacity(256);
    let mut text_buf = Vec::with_capacity(256);
    let mut strings: Vec<String> = Vec::new();
    let mut in_si = false;
    let mut in_t = false;
    let mut current_si = String::new();

    while let Ok(true) = xml.next_tag(&mut tag_buf, if in_t { Some(&mut text_buf) } else { None }) {
        if in_t {
            if let Ok(txt) = std::str::from_utf8(&text_buf) {
                current_si.push_str(&unescape_xml(txt));
            }
            if tag_buf.starts_with(b"</t") {
                in_t = false;
            }
            continue;
        }

        if tag_buf.starts_with(b"<si") && (tag_buf.len() == 4 || tag_buf[3] == b' ' || tag_buf[3] == b'>') {
            in_si = true;
            current_si.clear();
        } else if tag_buf.starts_with(b"</si") {
            if in_si {
                strings.push(std::mem::take(&mut current_si));
                in_si = false;
            }
        } else if in_si
            && (tag_buf == b"<t>" || tag_buf.starts_with(b"<t "))
            && !tag_buf.ends_with(b"/>")
        {
            in_t = true;
        }
    }

    strings
}

#[derive(Debug, Default)]
pub struct FastSheetBatch {
    pub rows: Vec<Vec<String>>,
    pub style_rows: HashMap<usize, Vec<u16>>,
    pub row_heights: HashMap<usize, f32>,
    pub formulas: HashMap<String, String>,
    pub raw_cell_values: HashMap<String, String>,
    pub max_cols: usize,
}

#[derive(Debug, Default)]
pub struct FastSheetHeaderMeta {
    pub col_widths: Vec<Option<f32>>,
    pub dimension_rows: usize,
    pub dimension_cols: usize,
}

#[derive(Debug, Default)]
pub struct FastSheetFooterMeta {
    pub merges: Vec<(usize, usize, usize, usize)>,
    pub auto_filter: Option<(usize, usize, usize, usize)>,
}

/// Format an Excel serial date number (1900 date system) as YYYY-MM-DD (or with HH:MM:SS).
fn format_excel_serial_date(serial: f64) -> Option<String> {
    if !serial.is_finite() || serial < 1.0 || serial > 2_958_465.0 {
        return None;
    }
    let days = serial.floor() as i64;
    // Excel 1900 leap-year bug adjustment
    let adj_days = if days >= 60 { days - 2 } else { days - 1 };
    let base = chrono::NaiveDate::from_ymd_opt(1900, 1, 1)?;
    let date = base.checked_add_signed(chrono::Duration::days(adj_days))?;
    let frac = serial.fract();
    if frac.abs() < 1e-6 {
        Some(date.format("%Y-%m-%d").to_string())
    } else {
        let total_secs = (frac * 86400.0).round() as u32;
        let h = (total_secs / 3600) % 24;
        let m = (total_secs % 3600) / 60;
        let s = total_secs % 60;
        Some(format!("{} {:02}:{:02}:{:02}", date.format("%Y-%m-%d"), h, m, s))
    }
}

/// Detect whether a numFmt code is a date/time format.
#[inline]
fn is_date_num_fmt(fmt: &str) -> bool {
    let mut in_quotes = false;
    let mut escaped = false;
    for ch in fmt.chars() {
        if escaped {
            escaped = false;
            continue;
        }
        if ch == '\\' {
            escaped = true;
            continue;
        }
        if ch == '"' {
            in_quotes = !in_quotes;
            continue;
        }
        if !in_quotes && matches!(ch, 'y' | 'Y' | 'd' | 'D' | 'h' | 'H' | 's' | 'S') {
            return true;
        }
    }
    false
}

/// Single-pass streaming `.xlsx` worksheet parser!
/// Calls `on_header` once before `<sheetData>`, then `on_batch` repeatedly (first at `first_batch_rows`,
/// then every `chunk_rows`), then `on_footer` after `</sheetData>`.
pub fn stream_parse_xlsx_sheet<R, FHeader, FBatch, FFooter, FNumFmt>(
    read: R,
    shared_strings: &[String],
    styles_len: usize,
    num_fmts: &[Option<String>],
    format_number: FNumFmt,
    first_batch_rows: usize,
    chunk_rows: usize,
    cancelled: &Arc<AtomicBool>,
    mut on_header: FHeader,
    mut on_batch: FBatch,
    mut on_footer: FFooter,
) where
    R: std::io::Read,
    FHeader: FnMut(FastSheetHeaderMeta),
    FBatch: FnMut(FastSheetBatch, bool),
    FFooter: FnMut(FastSheetFooterMeta),
    FNumFmt: Fn(f64, &str) -> Option<String>,
{
    let mut xml = FastXmlReader::new(BufReader::with_capacity(256 * 1024, read));
    let mut tag_buf = Vec::with_capacity(512);
    let mut text_buf = Vec::with_capacity(512);

    let mut header = FastSheetHeaderMeta::default();
    let mut footer = FastSheetFooterMeta::default();
    let mut header_emitted = false;

    let mut in_cols = false;
    let mut in_sheet_data = false;
    let mut in_merge_cells = false;

    // Cell parsing state
    let mut cur_row_idx: usize = 0;
    let mut next_expected_row: usize = 0;
    let mut cur_row_cells: Vec<String> = Vec::new();
    let mut cur_row_styles: Vec<u16> = Vec::new();
    let mut cur_row_has_style = false;
    let mut cur_row_default_style: u16 = 0;
    let mut in_row = false;

    let mut cur_col_idx: usize = 0;
    let mut cur_cell_type: u8 = 0; // 0=num, 1=s, 2=inlineStr, 3=str/e, 4=b
    let mut cur_cell_style: u16 = 0;
    let mut in_v = false;
    let mut in_f = false;
    let mut in_is = false;
    let mut in_is_t = false;
    let mut inline_str_acc = String::new();
    let mut batch_max_cols: usize = 0;

    let mut batch = FastSheetBatch::default();
    let mut batch_row_count: usize = 0;
    let mut total_emitted_rows: usize = 0;
    let mut first_batch_sent = false;

    loop {
        let need_text = in_v || in_f || in_is_t;
        let ok = match xml.next_tag(&mut tag_buf, if need_text { Some(&mut text_buf) } else { None })
        {
            Ok(v) => v,
            Err(_) => break,
        };
        if !ok {
            break;
        }

        // Fast path: inside <v>, <f>, or <is><t>
        if in_is_t {
            if let Ok(txt) = std::str::from_utf8(&text_buf) {
                inline_str_acc.push_str(&unescape_xml(txt));
            }
            if tag_buf.starts_with(b"</t") {
                in_is_t = false;
            }
            continue;
        }
        if in_v {
            if let Ok(raw_v) = std::str::from_utf8(&text_buf) {
                let val_str = match cur_cell_type {
                    1 => {
                        // Shared string index
                        raw_v
                            .trim()
                            .parse::<usize>()
                            .ok()
                            .and_then(|idx| shared_strings.get(idx))
                            .cloned()
                            .unwrap_or_default()
                    }
                    3 => unescape_xml(raw_v),
                    4 => {
                        if raw_v.trim() == "1" {
                            "TRUE".to_string()
                        } else {
                            "FALSE".to_string()
                        }
                    }
                    _ => {
                        // Numeric value
                        let trimmed = raw_v.trim();
                        if let Ok(num) = trimmed.parse::<f64>() {
                            let plain = if num.fract() == 0.0
                                && num >= (i64::MIN as f64)
                                && num <= (i64::MAX as f64)
                            {
                                (num as i64).to_string()
                            } else {
                                let rounded = (num * 1e10).round() / 1e10;
                                rounded.to_string()
                            };
                            if let Some(Some(fmt_code)) = num_fmts.get(cur_cell_style as usize) {
                                if is_date_num_fmt(fmt_code) {
                                    if let Some(dt_str) = format_excel_serial_date(num) {
                                        dt_str
                                    } else {
                                        plain
                                    }
                                } else if let Some(formatted) = format_number(num, fmt_code) {
                                    if formatted != plain {
                                        batch.raw_cell_values.insert(
                                            format!("{},{}", cur_row_idx, cur_col_idx),
                                            plain,
                                        );
                                    }
                                    formatted
                                } else {
                                    plain
                                }
                            } else {
                                plain
                            }
                        } else {
                            trimmed.to_string()
                        }
                    }
                };
                if cur_col_idx >= cur_row_cells.len() {
                    cur_row_cells.resize(cur_col_idx + 1, String::new());
                }
                cur_row_cells[cur_col_idx] = val_str;
                if cur_col_idx + 1 > batch_max_cols {
                    batch_max_cols = cur_col_idx + 1;
                }
            }
            in_v = false;
            continue;
        }
        if in_f {
            if let Ok(f_txt) = std::str::from_utf8(&text_buf) {
                let trimmed = unescape_xml(f_txt.trim());
                if !trimmed.is_empty() {
                    let normalized = if trimmed.starts_with('=') {
                        trimmed
                    } else {
                        format!("={}", trimmed)
                    };
                    batch
                        .formulas
                        .insert(format!("{},{}", cur_row_idx, cur_col_idx), normalized);
                }
            }
            in_f = false;
            continue;
        }

        if in_sheet_data {
            if tag_buf.starts_with(b"<c ") || tag_buf == b"<c>" {
                let tag = match std::str::from_utf8(&tag_buf) {
                    Ok(s) => s,
                    Err(_) => continue,
                };
                if let Some(r_attr) = fast_get_attr(tag, "r") {
                    if let Some((_r0, c0)) = fast_parse_cell_ref(r_attr) {
                        cur_col_idx = c0;
                    }
                }
                cur_cell_type = match fast_get_attr(tag, "t") {
                    Some("s") => 1,
                    Some("inlineStr") => 2,
                    Some("str") | Some("e") => 3,
                    Some("b") => 4,
                    _ => 0,
                };
                cur_cell_style = fast_get_attr(tag, "s")
                    .and_then(|s| s.parse::<u16>().ok())
                    .filter(|&s| (s as usize) < styles_len)
                    .unwrap_or(0);
                if cur_cell_style != 0 {
                    if cur_col_idx >= cur_row_styles.len() {
                        cur_row_styles.resize(cur_col_idx + 1, 0);
                    }
                    cur_row_styles[cur_col_idx] = cur_cell_style;
                    cur_row_has_style = true;
                }
                if cur_col_idx + 1 > batch_max_cols {
                    batch_max_cols = cur_col_idx + 1;
                }
            } else if tag_buf == b"<v>" || tag_buf.starts_with(b"<v ") {
                if !tag_buf.ends_with(b"/>") {
                    in_v = true;
                }
            } else if tag_buf == b"<is>" || tag_buf.starts_with(b"<is ") {
                in_is = true;
                inline_str_acc.clear();
            } else if tag_buf.starts_with(b"</is") {
                if in_is {
                    if cur_col_idx >= cur_row_cells.len() {
                        cur_row_cells.resize(cur_col_idx + 1, String::new());
                    }
                    cur_row_cells[cur_col_idx] = std::mem::take(&mut inline_str_acc);
                    if cur_col_idx + 1 > batch_max_cols {
                        batch_max_cols = cur_col_idx + 1;
                    }
                    in_is = false;
                }
            } else if in_is && (tag_buf == b"<t>" || tag_buf.starts_with(b"<t ")) {
                if !tag_buf.ends_with(b"/>") {
                    in_is_t = true;
                }
            } else if tag_buf == b"<f>" || tag_buf.starts_with(b"<f ") {
                if !tag_buf.ends_with(b"/>") {
                    in_f = true;
                }
            } else if tag_buf.starts_with(b"</c") {
                cur_col_idx += 1;
            } else if tag_buf.starts_with(b"<row ") || tag_buf == b"<row>" {
                let tag = match std::str::from_utf8(&tag_buf) {
                    Ok(s) => s,
                    Err(_) => continue,
                };
                cur_row_idx = fast_get_attr(tag, "r")
                    .and_then(|s| s.parse::<usize>().ok())
                    .map(|r| r.saturating_sub(1))
                    .unwrap_or(next_expected_row);

                // Pad any gap rows cleanly (cap gap padding per jump to avoid malformed sparse bombs)
                if cur_row_idx > next_expected_row && cur_row_idx - next_expected_row <= 50_000 {
                    while next_expected_row < cur_row_idx {
                        batch.rows.push(Vec::new());
                        batch_row_count += 1;
                        next_expected_row += 1;
                    }
                } else if cur_row_idx > next_expected_row {
                    next_expected_row = cur_row_idx;
                }

                cur_row_cells.clear();
                cur_row_styles.clear();
                cur_row_has_style = false;
                cur_row_default_style = 0;
                cur_col_idx = 0;
                in_row = true;

                if let Some(ht) = fast_get_attr(tag, "ht").and_then(|s| s.parse::<f32>().ok()) {
                    batch
                        .row_heights
                        .insert(cur_row_idx, (ht * 1.333).clamp(4.0, 320.0));
                }
                if fast_get_attr(tag, "customFormat") == Some("1") {
                    if let Some(s_idx) = fast_get_attr(tag, "s").and_then(|s| s.parse::<u16>().ok())
                    {
                        if (s_idx as usize) < styles_len {
                            cur_row_default_style = s_idx;
                        }
                    }
                }
            } else if tag_buf.starts_with(b"</row") {
                if in_row {
                    if cur_row_default_style != 0 {
                        let target_cols = batch_max_cols.max(cur_row_cells.len());
                        if cur_row_styles.len() < target_cols {
                            cur_row_styles.resize(target_cols, 0);
                        }
                        for s in &mut cur_row_styles {
                            if *s == 0 {
                                *s = cur_row_default_style;
                            }
                        }
                        cur_row_has_style = true;
                    }
                    if cur_row_has_style {
                        batch
                            .style_rows
                            .insert(cur_row_idx, std::mem::take(&mut cur_row_styles));
                    }
                    batch.rows.push(std::mem::take(&mut cur_row_cells));
                    batch_row_count += 1;
                    next_expected_row = cur_row_idx + 1;
                    in_row = false;

                    let threshold = if !first_batch_sent {
                        first_batch_rows
                    } else {
                        chunk_rows
                    };
                    if batch_row_count >= threshold {
                        if cancelled.load(Ordering::Relaxed) {
                            return;
                        }
                        batch.max_cols = batch_max_cols;
                        total_emitted_rows += batch.rows.len();
                        let is_first = !first_batch_sent;
                        first_batch_sent = true;
                        on_batch(std::mem::take(&mut batch), is_first);
                        batch_row_count = 0;
                    }
                }
            } else if tag_buf.starts_with(b"</sheetData") {
                in_sheet_data = false;
                if !batch.rows.is_empty() || !first_batch_sent {
                    batch.max_cols = batch_max_cols;
                    total_emitted_rows += batch.rows.len();
                    let is_first = !first_batch_sent;
                    first_batch_sent = true;
                    on_batch(std::mem::take(&mut batch), is_first);
                    batch_row_count = 0;
                }
            }
        } else if in_cols {
            if tag_buf.starts_with(b"<col ") {
                if let Ok(tag) = std::str::from_utf8(&tag_buf) {
                    let min_c = fast_get_attr(tag, "min")
                        .and_then(|s| s.parse::<usize>().ok())
                        .unwrap_or(1);
                    let max_c = fast_get_attr(tag, "max")
                        .and_then(|s| s.parse::<usize>().ok())
                        .unwrap_or(min_c);
                    if let Some(w) = fast_get_attr(tag, "width").and_then(|s| s.parse::<f32>().ok())
                    {
                        let px = (w * 7.5 + 5.0).clamp(6.0, 480.0);
                        let start = min_c.saturating_sub(1);
                        let end = max_c.saturating_sub(1).min(512);
                        if end + 1 > header.col_widths.len() {
                            header.col_widths.resize(end + 1, None);
                        }
                        for c in start..=end {
                            header.col_widths[c] = Some(px);
                        }
                    }
                }
            } else if tag_buf.starts_with(b"</cols") {
                in_cols = false;
            }
        } else if in_merge_cells {
            if tag_buf.starts_with(b"<mergeCell ") {
                if let Ok(tag) = std::str::from_utf8(&tag_buf) {
                    if let Some(ref_str) = fast_get_attr(tag, "ref") {
                        if let Some((a, b)) = ref_str.split_once(':') {
                            if let (Some((r1, c1)), Some((r2, c2))) =
                                (fast_parse_cell_ref(a.trim()), fast_parse_cell_ref(b.trim()))
                            {
                                footer
                                    .merges
                                    .push((r1.min(r2), c1.min(c2), r1.max(r2), c1.max(c2)));
                            }
                        }
                    }
                }
            } else if tag_buf.starts_with(b"</mergeCells") {
                in_merge_cells = false;
            }
        } else if tag_buf.starts_with(b"<sheetData") {
            if !header_emitted {
                header_emitted = true;
                on_header(std::mem::take(&mut header));
            }
            if !tag_buf.ends_with(b"/>") {
                in_sheet_data = true;
            }
        } else if tag_buf.starts_with(b"<cols") && !tag_buf.ends_with(b"/>") {
            in_cols = true;
        } else if tag_buf.starts_with(b"<dimension ") {
            if let Ok(tag) = std::str::from_utf8(&tag_buf) {
                if let Some(ref_str) = fast_get_attr(tag, "ref") {
                    if let Some((_a, b)) = ref_str.split_once(':') {
                        if let Some((r2, c2)) = fast_parse_cell_ref(b.trim()) {
                            header.dimension_rows = r2 + 1;
                            header.dimension_cols = c2 + 1;
                            batch_max_cols = batch_max_cols.max(c2 + 1);
                        }
                    }
                }
            }
        } else if tag_buf.starts_with(b"<mergeCells") && !tag_buf.ends_with(b"/>") {
            in_merge_cells = true;
        } else if tag_buf.starts_with(b"<autoFilter ") && footer.auto_filter.is_none() {
            if let Ok(tag) = std::str::from_utf8(&tag_buf) {
                if let Some(ref_str) = fast_get_attr(tag, "ref") {
                    if let Some((a, b)) = ref_str.split_once(':') {
                        if let (Some((r1, c1)), Some((r2, c2))) =
                            (fast_parse_cell_ref(a.trim()), fast_parse_cell_ref(b.trim()))
                        {
                            footer.auto_filter =
                                Some((r1.min(r2), c1.min(c2), r1.max(r2), c1.max(c2)));
                        }
                    }
                }
            }
        }
    }

    let _ = total_emitted_rows;
    if !header_emitted {
        on_header(header);
    }
    if !first_batch_sent {
        on_batch(batch, true);
    }
    on_footer(footer);
}

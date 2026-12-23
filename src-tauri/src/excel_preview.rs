use base64::Engine as _;
use calamine::{open_workbook_auto, Data, Reader, Sheets};
use dashmap::DashMap;
use serde::{Deserialize, Serialize};
use std::cmp::Ordering as CmpOrdering;
use std::collections::HashMap;
use std::fs::File;
use std::io::{BufRead, BufReader, Read};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::Instant;
use zip::ZipArchive;

use crate::excel_fast_xlsx::{parse_shared_strings_streaming, stream_parse_xlsx_sheet};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExcelMergeRange {
    pub row: usize,
    pub col: usize,
    pub rowspan: usize,
    pub colspan: usize,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExcelBorderSide {
    pub style: String, // "thin" | "medium" | "thick" | "dashed" | "dotted" | "double"
    pub color: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExcelCellStyle {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub font_family: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub font_size: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub font_color: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bold: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub italic: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub underline: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub strike: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bg_color: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub align_h: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub align_v: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wrap_text: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub border_top: Option<ExcelBorderSide>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub border_right: Option<ExcelBorderSide>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub border_bottom: Option<ExcelBorderSide>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub border_left: Option<ExcelBorderSide>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExcelChartSeries {
    pub name: String,
    pub categories: Vec<String>,
    pub values: Vec<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExcelChartLineStyle {
    pub visible: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub width_px: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dash: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExcelChartInfo {
    pub chart_type: String, // "column" | "bar" | "line" | "pie" | "doughnut" | "area" | "scatter"
    pub title: String,
    pub series: Vec<ExcelChartSeries>,
    pub reverse_categories: bool,
    pub reverse_values: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub val_min: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub val_max: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub val_major_unit: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub val_minor_unit: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub val_num_fmt: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cat_num_fmt: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub val_disp_unit: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub val_axis_title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cat_axis_title: Option<String>,
    pub show_val_axis: bool,
    pub show_cat_axis: bool,
    pub show_major_gridlines: bool,
    pub show_minor_gridlines: bool,
    pub show_cat_gridlines: bool,
    pub show_cat_minor_gridlines: bool,
    pub show_legend: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title_font_size: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub val_axis_font_size: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cat_axis_font_size: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub val_title_font_size: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cat_title_font_size: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub legend_font_size: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title_color: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub val_axis_color: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cat_axis_color: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub val_axis_bold: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cat_axis_bold: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cat_label_rot: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub val_tick_lbl_pos: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cat_tick_lbl_pos: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub val_major_tick: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cat_major_tick: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub val_axis_line: Option<ExcelChartLineStyle>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cat_axis_line: Option<ExcelChartLineStyle>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub major_grid_line: Option<ExcelChartLineStyle>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub minor_grid_line: Option<ExcelChartLineStyle>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cat_grid_line: Option<ExcelChartLineStyle>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExcelShapeTextRun {
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub font_family: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub font_size: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bold: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub italic: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub underline: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub strike: Option<bool>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExcelShapeParagraph {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub align_h: Option<String>,
    pub runs: Vec<ExcelShapeTextRun>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExcelShapeInfo {
    /// "sp" | "cxn" | "group"
    pub shape_kind: String,
    /// OOXML preset geometry: "rect", "roundRect", "ellipse", "rightArrow", "line", etc.
    pub prst_geom: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty", default)]
    pub paragraphs: Vec<ExcelShapeParagraph>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fill_color: Option<String>,
    pub no_fill: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stroke_color: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stroke_width_px: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stroke_dash: Option<String>,
    pub no_stroke: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text_color: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub font_size: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bold: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub align_h: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub align_v: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rot_deg: Option<f32>,
    pub flip_h: bool,
    pub flip_v: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub head_end: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tail_end: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rel_x: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rel_y: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rel_w: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rel_h: Option<f32>,
    #[serde(skip_serializing_if = "Vec::is_empty", default)]
    pub children: Vec<ExcelShapeInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExcelFloatingDrawing {
    pub kind: String, // "image" | "chart" | "shape"
    pub from_row: usize,
    pub from_col: usize,
    pub to_row: usize,
    pub to_col: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from_col_off_px: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from_row_off_px: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub to_col_off_px: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub to_row_off_px: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub width_px: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub height_px: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image_data_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image_filter: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image_border: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub chart: Option<ExcelChartInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shape: Option<ExcelShapeInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExcelAutoFilterRange {
    pub start_row: usize,
    pub start_col: usize,
    pub end_row: usize,
    pub end_col: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExcelSheetData {
    pub sheet_names: Vec<String>,
    pub selected_sheet: String,
    pub total_rows: usize,
    pub total_cols: usize,
    pub row_offset: usize,
    pub col_offset: usize,
    pub rows: Vec<Vec<String>>,
    pub merges: Vec<ExcelMergeRange>,
    pub truncated: bool,
    pub styles: Vec<ExcelCellStyle>,
    pub style_rows: Vec<Vec<u16>>,
    pub col_widths: Vec<Option<f32>>,
    pub row_heights: Vec<Option<f32>>,
    pub has_styles: bool,
    pub drawings: Vec<ExcelFloatingDrawing>,
    pub auto_filter: Option<ExcelAutoFilterRange>,
    /// 서식(단위 등)이 적용된 셀의 원본 값 맵 ("row,col" -> raw string)
    pub raw_cell_values: HashMap<String, String>,
    /// 수식이 적용된 셀 맵 ("row,col" -> "=SUM(B2:B20)")
    pub formulas: HashMap<String, String>,
}

// --- OOXML Color Helpers ---

const INDEXED_COLORS: [&str; 64] = [
    "#000000", "#FFFFFF", "#FF0000", "#00FF00", "#0000FF", "#FFFF00", "#FF00FF", "#00FFFF",
    "#000000", "#FFFFFF", "#FF0000", "#00FF00", "#0000FF", "#FFFF00", "#FF00FF", "#00FFFF",
    "#800000", "#008000", "#000080", "#808000", "#800080", "#008080", "#C0C0C0", "#808080",
    "#9999FF", "#993366", "#FFFFCC", "#CCFFFF", "#660066", "#FF8080", "#0066CC", "#CCCCFF",
    "#000080", "#FF00FF", "#FFFF00", "#00FFFF", "#800080", "#800000", "#008080", "#0000FF",
    "#00CCFF", "#CCFFFF", "#CCFFCC", "#FFFF99", "#99CCFF", "#FF99CC", "#CC99FF", "#FFCC99",
    "#3366FF", "#33CCCC", "#99CC00", "#FFCC00", "#FF9900", "#FF6600", "#666699", "#969696",
    "#003366", "#339966", "#003300", "#333300", "#993300", "#993366", "#333399", "#333333",
];

fn default_theme_colors() -> Vec<String> {
    vec![
        "#FFFFFF".into(), // 0: lt1
        "#000000".into(), // 1: dk1
        "#E7E6E6".into(), // 2: lt2
        "#44546A".into(), // 3: dk2
        "#4472C4".into(), // 4: accent1
        "#ED7D31".into(), // 5: accent2
        "#A5A5A5".into(), // 6: accent3
        "#FFC000".into(), // 7: accent4
        "#5B9BD5".into(), // 8: accent5
        "#70AD47".into(), // 9: accent6
        "#0563C1".into(), // 10: hlink
        "#954F72".into(), // 11: folHlink
    ]
}

fn apply_tint(hex: &str, tint: f64) -> String {
    if tint.abs() < 1e-6 {
        return hex.to_string();
    }
    let clean = hex.trim_start_matches('#');
    if clean.len() != 6 {
        return hex.to_string();
    }
    let r = u8::from_str_radix(&clean[0..2], 16).unwrap_or(0) as f64 / 255.0;
    let g = u8::from_str_radix(&clean[2..4], 16).unwrap_or(0) as f64 / 255.0;
    let b = u8::from_str_radix(&clean[4..6], 16).unwrap_or(0) as f64 / 255.0;

    let max = r.max(g).max(b);
    let min = r.min(g).min(b);
    let mut l = (max + min) / 2.0;
    let d = max - min;
    let (h, s) = if d.abs() < 1e-9 {
        (0.0, 0.0)
    } else {
        let s = if l > 0.5 { d / (2.0 - max - min) } else { d / (max + min) };
        let mut h = if (max - r).abs() < 1e-9 {
            (g - b) / d + if g < b { 6.0 } else { 0.0 }
        } else if (max - g).abs() < 1e-9 {
            (b - r) / d + 2.0
        } else {
            (r - g) / d + 4.0
        };
        h /= 6.0;
        (h, s)
    };

    if tint < 0.0 {
        l *= 1.0 + tint;
    } else {
        l = l * (1.0 - tint) + tint;
    }
    l = l.clamp(0.0, 1.0);

    let hue_to_rgb = |p: f64, q: f64, mut t: f64| -> f64 {
        if t < 0.0 { t += 1.0; }
        if t > 1.0 { t -= 1.0; }
        if t < 1.0 / 6.0 { return p + (q - p) * 6.0 * t; }
        if t < 0.5 { return q; }
        if t < 2.0 / 3.0 { return p + (q - p) * (2.0 / 3.0 - t) * 6.0; }
        p
    };

    let (nr, ng, nb) = if s.abs() < 1e-9 {
        (l, l, l)
    } else {
        let q = if l < 0.5 { l * (1.0 + s) } else { l + s - l * s };
        let p = 2.0 * l - q;
        (
            hue_to_rgb(p, q, h + 1.0 / 3.0),
            hue_to_rgb(p, q, h),
            hue_to_rgb(p, q, h - 1.0 / 3.0),
        )
    };

    format!(
        "#{:02X}{:02X}{:02X}",
        (nr * 255.0).round().clamp(0.0, 255.0) as u8,
        (ng * 255.0).round().clamp(0.0, 255.0) as u8,
        (nb * 255.0).round().clamp(0.0, 255.0) as u8,
    )
}

// --- Lightweight XML Attribute & Element Helpers ---

fn get_attr<'a>(tag: &'a str, attr_name: &str) -> Option<&'a str> {
    let bytes = tag.as_bytes();
    let needle = attr_name.as_bytes();
    let n_len = needle.len();
    let mut i = 0;
    while i + n_len + 2 < bytes.len() {
        if &bytes[i..i + n_len] == needle {
            let prev_ok = i == 0 || bytes[i - 1].is_ascii_whitespace() || bytes[i - 1] == b':';
            if prev_ok && bytes[i + n_len] == b'=' {
                let quote = bytes[i + n_len + 1];
                if quote == b'"' || quote == b'\'' {
                    let start = i + n_len + 2;
                    if let Some(end_rel) = bytes[start..].iter().position(|&b| b == quote) {
                        return Some(&tag[start..start + end_rel]);
                    }
                }
            }
        }
        i += 1;
    }
    None
}

fn extract_section<'a>(xml: &'a str, tag: &str) -> Option<&'a str> {
    let open = format!("<{}", tag);
    let close = format!("</{}>", tag);
    let start = xml.find(&open)?;
    let tag_end = xml[start..].find('>')? + start + 1;
    if xml[start..tag_end].ends_with("/>") {
        return None;
    }
    let end = xml[tag_end..].find(&close)? + tag_end;
    Some(&xml[tag_end..end])
}

fn iter_elements<'a>(xml: &'a str, tag: &str) -> Vec<&'a str> {
    let mut out = Vec::new();
    let open = format!("<{}", tag);
    let close = format!("</{}>", tag);
    let mut pos = 0;
    while let Some(rel) = xml[pos..].find(&open) {
        let start = pos + rel;
        let after_name = start + open.len();
        if after_name < xml.len() {
            let next_b = xml.as_bytes()[after_name];
            if next_b != b' ' && next_b != b'>' && next_b != b'/' && next_b != b'\t' && next_b != b'\n' && next_b != b'\r' {
                pos = after_name;
                continue;
            }
        }
        let Some(gt_rel) = xml[start..].find('>') else { break };
        let tag_end = start + gt_rel + 1;
        if xml[start..tag_end].ends_with("/>") {
            out.push(&xml[start..tag_end]);
            pos = tag_end;
        } else if let Some(close_rel) = xml[tag_end..].find(&close) {
            let elem_end = tag_end + close_rel + close.len();
            out.push(&xml[start..elem_end]);
            pos = elem_end;
        } else {
            break;
        }
    }
    out
}

fn parse_color_tag(tag: &str, theme_colors: &[String]) -> Option<String> {
    if let Some(rgb) = get_attr(tag, "rgb") {
        let clean = rgb.trim();
        if clean.len() == 8 {
            return Some(format!("#{}", &clean[2..8]));
        } else if clean.len() == 6 {
            return Some(format!("#{}", clean));
        }
    }
    if let Some(theme_str) = get_attr(tag, "theme") {
        if let Ok(idx) = theme_str.parse::<usize>() {
            if let Some(base) = theme_colors.get(idx) {
                let tint = get_attr(tag, "tint")
                    .and_then(|t| t.parse::<f64>().ok())
                    .unwrap_or(0.0);
                return Some(apply_tint(base, tint));
            }
        }
    }
    if let Some(idx_str) = get_attr(tag, "indexed") {
        if let Ok(idx) = idx_str.parse::<usize>() {
            if idx < INDEXED_COLORS.len() {
                return Some(INDEXED_COLORS[idx].to_string());
            }
        }
    }
    None
}

fn parse_theme_colors(theme_xml: &str) -> Vec<String> {
    let mut colors = default_theme_colors();
    // OOXML theme index mapping: 0=lt1, 1=dk1, 2=lt2, 3=dk2, 4..9=accent1..6, 10=hlink, 11=folHlink
    let keys = [
        "a:lt1", "a:dk1", "a:lt2", "a:dk2",
        "a:accent1", "a:accent2", "a:accent3", "a:accent4", "a:accent5", "a:accent6",
        "a:hlink", "a:folHlink",
    ];
    for (i, key) in keys.iter().enumerate() {
        if let Some(section) = extract_section(theme_xml, key) {
            if let Some(val) = get_attr(section, "lastClr").or_else(|| get_attr(section, "val")) {
                if val.len() == 6 && val.chars().all(|c| c.is_ascii_hexdigit()) {
                    colors[i] = format!("#{}", val.to_uppercase());
                }
            }
        }
    }
    colors
}

#[derive(Default, Clone)]
struct ParsedFont {
    family: Option<String>,
    size: Option<f32>,
    color: Option<String>,
    bold: bool,
    italic: bool,
    underline: bool,
    strike: bool,
}

#[derive(Default, Clone)]
struct ParsedBorder {
    top: Option<ExcelBorderSide>,
    right: Option<ExcelBorderSide>,
    bottom: Option<ExcelBorderSide>,
    left: Option<ExcelBorderSide>,
}

fn parse_border_side(border_xml: &str, side_tag: &str, theme_colors: &[String]) -> Option<ExcelBorderSide> {
    let elems = iter_elements(border_xml, side_tag);
    let elem = elems.first()?;
    let style = get_attr(elem, "style")?.to_string();
    if style.is_empty() || style == "none" {
        return None;
    }
    let color = iter_elements(elem, "color")
        .first()
        .and_then(|c| parse_color_tag(c, theme_colors));
    Some(ExcelBorderSide { style, color })
}

fn builtin_num_fmt(id: usize) -> Option<&'static str> {
    match id {
        1 => Some("0"),
        2 => Some("0.00"),
        3 => Some("#,##0"),
        4 => Some("#,##0.00"),
        9 => Some("0%"),
        10 => Some("0.00%"),
        37 => Some("#,##0;(#,##0)"),
        38 => Some("#,##0;(#,##0)"),
        39 => Some("#,##0.00;(#,##0.00)"),
        40 => Some("#,##0.00;(#,##0.00)"),
        41 => Some("#,##0"),
        42 => Some("$#,##0"),
        43 => Some("#,##0.00"),
        44 => Some("$#,##0.00"),
        _ => None,
    }
}

fn unescape_xml_entities(s: &str) -> String {
    s.replace("&quot;", "\"")
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&apos;", "'")
}

fn insert_thousands_commas(int_str: &str) -> String {
    let bytes = int_str.as_bytes();
    let len = bytes.len();
    if len <= 3 {
        return int_str.to_string();
    }
    let mut out = String::with_capacity(len + len / 3);
    for (i, &b) in bytes.iter().enumerate() {
        if i > 0 && (len - i) % 3 == 0 {
            out.push(',');
        }
        out.push(b as char);
    }
    out
}

/// Excel numFmt 포맷 코드로 숫자 및 단위(원, %, kg, 통화 기호, 천단위 콤마 등)를 포맷팅합니다.
fn format_excel_number(val: f64, fmt_raw: &str) -> Option<String> {
    let fmt_unescaped = unescape_xml_entities(fmt_raw);
    let trimmed = fmt_unescaped.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("General") || trimmed == "@" {
        return None;
    }

    // 날짜/시간 서식은 calamine DateTime 처리에 맡김 (따옴표 밖의 y/m/d/h/s 패턴 감지)
    let mut in_q = false;
    let mut in_b = false;
    let mut has_num_placeholder = false;
    let mut has_date_token = false;
    for ch in trimmed.chars() {
        if ch == '"' { in_q = !in_q; continue; }
        if in_q { continue; }
        if ch == '[' { in_b = true; continue; }
        if ch == ']' { in_b = false; continue; }
        if in_b { continue; }
        if ch == '0' || ch == '#' { has_num_placeholder = true; }
        if matches!(ch, 'y' | 'Y' | 'd' | 'D' | 'h' | 'H') { has_date_token = true; }
    }
    if has_date_token && !has_num_placeholder {
        return None;
    }
    if !has_num_placeholder {
        return None;
    }

    // 세미콜론으로 구분된 섹션 (양수;음수;0)
    let sections: Vec<&str> = {
        let mut secs = Vec::new();
        let mut start = 0usize;
        let mut q = false;
        for (i, ch) in trimmed.char_indices() {
            if ch == '"' { q = !q; }
            else if ch == ';' && !q {
                secs.push(&trimmed[start..i]);
                start = i + 1;
            }
        }
        secs.push(&trimmed[start..]);
        secs
    };

    let (section, abs_val, auto_minus) = if val < 0.0 {
        if sections.len() >= 2 && !sections[1].trim().is_empty() {
            (sections[1], val.abs(), false)
        } else {
            (sections[0], val.abs(), true)
        }
    } else if val == 0.0 && sections.len() >= 3 && !sections[2].trim().is_empty() {
        (sections[2], 0.0, false)
    } else {
        (sections[0], val, false)
    };

    // 접두사(prefix), 숫자 패턴, 접미사(suffix) 추출
    let mut prefix = String::new();
    let mut suffix = String::new();
    let mut num_pattern = String::new();
    let mut seen_num = false;
    let mut seen_percent = false;

    let chars: Vec<char> = section.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if ch == '"' {
            // 따옴표 안의 리터럴 단위 (예: "원", " kg", "개")
            i += 1;
            let mut lit = String::new();
            while i < chars.len() && chars[i] != '"' {
                lit.push(chars[i]);
                i += 1;
            }
            if i < chars.len() { i += 1; }
            if !seen_num { prefix.push_str(&lit); } else { suffix.push_str(&lit); }
            continue;
        }
        if ch == '[' {
            // [Red], [$₩-412], [$$-409] 등 대괄호 태그
            i += 1;
            let mut br = String::new();
            while i < chars.len() && chars[i] != ']' {
                br.push(chars[i]);
                i += 1;
            }
            if i < chars.len() { i += 1; }
            if let Some(rest) = br.strip_prefix('$') {
                let sym = rest.split('-').next().unwrap_or("");
                if !sym.is_empty() {
                    if !seen_num { prefix.push_str(sym); } else { suffix.push_str(sym); }
                }
            }
            continue;
        }
        if ch == '\\' && i + 1 < chars.len() {
            // 이스케이프 문자 (예: \원, \ )
            let next_ch = chars[i + 1];
            if !seen_num { prefix.push(next_ch); } else { suffix.push(next_ch); }
            i += 2;
            continue;
        }
        if ch == '_' || ch == '*' {
            // Excel 정렬 패딩 기호 (_), (* ) 무시
            i += 2;
            continue;
        }
        if matches!(ch, '0' | '#' | '?' | ',' | '.') {
            seen_num = true;
            num_pattern.push(ch);
            i += 1;
            continue;
        }
        if ch == '%' {
            seen_percent = true;
            suffix.push('%');
            i += 1;
            continue;
        }
        // 일반 리터럴 문자 (-, (, ), $, ₩, €, ¥, 공백 등)
        if !seen_num {
            prefix.push(ch);
        } else {
            suffix.push(ch);
        }
        i += 1;
    }

    if num_pattern.is_empty() {
        return None;
    }

    let scaled = if seen_percent { abs_val * 100.0 } else { abs_val };
    let use_comma = num_pattern.contains(',');
    let decimals = match num_pattern.find('.') {
        Some(dot_idx) => num_pattern[dot_idx + 1..]
            .chars()
            .filter(|c| *c == '0' || *c == '#' || *c == '?')
            .count(),
        None => 0,
    };
    let fixed_decimals = match num_pattern.find('.') {
        Some(dot_idx) => num_pattern[dot_idx + 1..]
            .chars()
            .filter(|c| *c == '0')
            .count(),
        None => 0,
    };

    let formatted_num = if decimals > 0 {
        let s = format!("{:.*}", decimals, scaled);
        let (int_p, frac_p) = s.split_once('.').unwrap_or((&s, ""));
        // '#' 자리의 불필요한 끝 0 제거 (최소 fixed_decimals 유지)
        let mut frac_trimmed = frac_p.to_string();
        while frac_trimmed.len() > fixed_decimals && frac_trimmed.ends_with('0') {
            frac_trimmed.pop();
        }
        let int_fmt = if use_comma { insert_thousands_commas(int_p) } else { int_p.to_string() };
        if frac_trimmed.is_empty() {
            int_fmt
        } else {
            format!("{}.{}", int_fmt, frac_trimmed)
        }
    } else {
        let rounded = scaled.round() as i64;
        let int_s = rounded.to_string();
        if use_comma { insert_thousands_commas(&int_s) } else { int_s }
    };

    let sign = if auto_minus { "-" } else { "" };
    Some(format!("{}{}{}{}", sign, prefix.trim_start(), formatted_num, suffix.trim_end()))
}

fn parse_styles_xml(styles_xml: &str, theme_colors: &[String]) -> (Vec<ExcelCellStyle>, Vec<Option<String>>) {
    // 0. Custom numFmts
    let mut num_fmt_map: HashMap<usize, String> = HashMap::new();
    if let Some(nf_sec) = extract_section(styles_xml, "numFmts") {
        for nf_el in iter_elements(nf_sec, "numFmt") {
            if let (Some(id_s), Some(code)) = (get_attr(nf_el, "numFmtId"), get_attr(nf_el, "formatCode")) {
                if let Ok(id) = id_s.parse::<usize>() {
                    num_fmt_map.insert(id, code.to_string());
                }
            }
        }
    }

    // 1. Fonts
    let mut fonts: Vec<ParsedFont> = Vec::new();
    if let Some(fonts_sec) = extract_section(styles_xml, "fonts") {
        for f_xml in iter_elements(fonts_sec, "font") {
            let mut pf = ParsedFont::default();
            if let Some(name_el) = iter_elements(f_xml, "name").first() {
                pf.family = get_attr(name_el, "val").map(|s| s.to_string());
            }
            if let Some(sz_el) = iter_elements(f_xml, "sz").first() {
                pf.size = get_attr(sz_el, "val").and_then(|s| s.parse::<f32>().ok());
            }
            if let Some(c_el) = iter_elements(f_xml, "color").first() {
                pf.color = parse_color_tag(c_el, theme_colors);
            }
            if let Some(b_el) = iter_elements(f_xml, "b").first() {
                pf.bold = get_attr(b_el, "val") != Some("0") && get_attr(b_el, "val") != Some("false");
            }
            if let Some(i_el) = iter_elements(f_xml, "i").first() {
                pf.italic = get_attr(i_el, "val") != Some("0") && get_attr(i_el, "val") != Some("false");
            }
            if let Some(u_el) = iter_elements(f_xml, "u").first() {
                pf.underline = get_attr(u_el, "val") != Some("none");
            }
            if let Some(s_el) = iter_elements(f_xml, "strike").first() {
                pf.strike = get_attr(s_el, "val") != Some("0") && get_attr(s_el, "val") != Some("false");
            }
            fonts.push(pf);
        }
    }

    // 2. Fills (background colors)
    let mut fills: Vec<Option<String>> = Vec::new();
    if let Some(fills_sec) = extract_section(styles_xml, "fills") {
        for fill_xml in iter_elements(fills_sec, "fill") {
            let mut bg = None;
            if let Some(pf_el) = iter_elements(fill_xml, "patternFill").first() {
                let ptype = get_attr(pf_el, "patternType").unwrap_or("");
                if ptype == "solid" {
                    if let Some(fg_el) = iter_elements(pf_el, "fgColor").first() {
                        bg = parse_color_tag(fg_el, theme_colors);
                    }
                }
            }
            fills.push(bg);
        }
    }

    // 3. Borders
    let mut borders: Vec<ParsedBorder> = Vec::new();
    if let Some(borders_sec) = extract_section(styles_xml, "borders") {
        for b_xml in iter_elements(borders_sec, "border") {
            borders.push(ParsedBorder {
                top: parse_border_side(b_xml, "top", theme_colors),
                right: parse_border_side(b_xml, "right", theme_colors),
                bottom: parse_border_side(b_xml, "bottom", theme_colors),
                left: parse_border_side(b_xml, "left", theme_colors),
            });
        }
    }

    // 4. cellXfs
    let mut styles: Vec<ExcelCellStyle> = Vec::new();
    let mut num_fmts: Vec<Option<String>> = Vec::new();
    if let Some(xfs_sec) = extract_section(styles_xml, "cellXfs") {
        for xf_xml in iter_elements(xfs_sec, "xf") {
            let mut cs = ExcelCellStyle::default();
            let nf_code = get_attr(xf_xml, "numFmtId")
                .and_then(|s| s.parse::<usize>().ok())
                .and_then(|id| {
                    num_fmt_map
                        .get(&id)
                        .cloned()
                        .or_else(|| builtin_num_fmt(id).map(|s| s.to_string()))
                });
            num_fmts.push(nf_code);

            if let Some(fid) = get_attr(xf_xml, "fontId").and_then(|s| s.parse::<usize>().ok()) {
                if let Some(f) = fonts.get(fid) {
                    cs.font_family = f.family.clone();
                    cs.font_size = f.size;
                    cs.font_color = f.color.clone();
                    if f.bold { cs.bold = Some(true); }
                    if f.italic { cs.italic = Some(true); }
                    if f.underline { cs.underline = Some(true); }
                    if f.strike { cs.strike = Some(true); }
                }
            }
            if let Some(fill_id) = get_attr(xf_xml, "fillId").and_then(|s| s.parse::<usize>().ok()) {
                if let Some(Some(bg)) = fills.get(fill_id) {
                    cs.bg_color = Some(bg.clone());
                }
            }
            if let Some(bid) = get_attr(xf_xml, "borderId").and_then(|s| s.parse::<usize>().ok()) {
                if let Some(b) = borders.get(bid) {
                    cs.border_top = b.top.clone();
                    cs.border_right = b.right.clone();
                    cs.border_bottom = b.bottom.clone();
                    cs.border_left = b.left.clone();
                }
            }
            if let Some(al_el) = iter_elements(xf_xml, "alignment").first() {
                if let Some(h) = get_attr(al_el, "horizontal") {
                    cs.align_h = Some(h.to_string());
                }
                if let Some(v) = get_attr(al_el, "vertical") {
                    cs.align_v = Some(v.to_string());
                }
                if get_attr(al_el, "wrapText") == Some("1") || get_attr(al_el, "wrapText") == Some("true") {
                    cs.wrap_text = Some(true);
                }
            }
            styles.push(cs);
        }
    }

    (styles, num_fmts)
}

fn read_zip_string(archive: &mut ZipArchive<File>, name: &str) -> Option<String> {
    let mut entry = archive.by_name(name).ok()?;
    let mut s = String::new();
    entry.read_to_string(&mut s).ok()?;
    Some(s)
}

fn find_sheet_xml_path(archive: &mut ZipArchive<File>, sheet_name: &str) -> Option<String> {
    let wb_xml = read_zip_string(archive, "xl/workbook.xml")?;
    let rels_xml = read_zip_string(archive, "xl/_rels/workbook.xml.rels")?;

    let mut target_rid: Option<String> = None;
    for sheet_el in iter_elements(&wb_xml, "sheet") {
        if get_attr(sheet_el, "name") == Some(sheet_name) {
            if let Some(rid) = get_attr(sheet_el, "r:id").or_else(|| get_attr(sheet_el, "id")) {
                target_rid = Some(rid.to_string());
                break;
            }
        }
    }
    let rid = target_rid?;

    for rel_el in iter_elements(&rels_xml, "Relationship") {
        if get_attr(rel_el, "Id") == Some(rid.as_str()) {
            if let Some(target) = get_attr(rel_el, "Target") {
                let clean = target.trim_start_matches('/');
                if clean.starts_with("xl/") {
                    return Some(clean.to_string());
                } else {
                    return Some(format!("xl/{}", clean));
                }
            }
        }
    }
    None
}

fn parse_cell_ref(r: &str) -> Option<(usize, usize)> {
    let bytes = r.as_bytes();
    let mut col = 0usize;
    let mut i = 0;
    while i < bytes.len() && bytes[i].is_ascii_alphabetic() {
        col = col * 26 + ((bytes[i].to_ascii_uppercase() - b'A') as usize + 1);
        i += 1;
    }
    if col == 0 || i >= bytes.len() {
        return None;
    }
    let row = r[i..].parse::<usize>().ok()?;
    if row == 0 {
        return None;
    }
    Some((row - 1, col - 1))
}

fn read_zip_bytes(archive: &mut ZipArchive<File>, name: &str) -> Option<Vec<u8>> {
    let mut entry = archive.by_name(name).ok()?;
    let mut buf = Vec::new();
    entry.read_to_end(&mut buf).ok()?;
    Some(buf)
}

fn resolve_zip_rel_path(base_dir: &str, target: &str) -> String {
    let clean = target.trim().replace('\\', "/");
    if let Some(stripped) = clean.strip_prefix('/') {
        return stripped.to_string();
    }
    let mut parts: Vec<&str> = base_dir.split('/').filter(|s| !s.is_empty()).collect();
    for seg in clean.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            other => parts.push(other),
        }
    }
    parts.join("/")
}

fn decode_xml_entities(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let bytes = input.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'&' {
            if let Some(semi_rel) = input[i..].find(';') {
                let entity = &input[i + 1..i + semi_rel];
                let decoded: Option<char> = match entity {
                    "amp" => Some('&'),
                    "lt" => Some('<'),
                    "gt" => Some('>'),
                    "quot" => Some('"'),
                    "apos" => Some('\''),
                    _ if entity.starts_with("#x") || entity.starts_with("#X") => {
                        u32::from_str_radix(&entity[2..], 16).ok().and_then(char::from_u32)
                    }
                    _ if entity.starts_with('#') => {
                        entity[1..].parse::<u32>().ok().and_then(char::from_u32)
                    }
                    _ => None,
                };
                if let Some(ch) = decoded {
                    out.push(ch);
                    i += semi_rel + 1;
                    continue;
                }
            }
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn extract_tag_text_values(xml: &str, tag: &str) -> Vec<String> {
    let mut out = Vec::new();
    for el in iter_elements(xml, tag) {
        if let Some(gt) = el.find('>') {
            let inner_start = gt + 1;
            let close = format!("</{}>", tag);
            if let Some(end) = el.rfind(&close) {
                if end >= inner_start {
                    out.push(decode_xml_entities(&el[inner_start..end]));
                }
            }
        }
    }
    out
}

/// Map legacy Wingdings / Wingdings 2 / Wingdings 3 / Webdings / Symbol glyphs (including PUA 0xF0xx)
/// to standard Unicode symbols so stars (★), checkmarks (✓), arrows (➤), and bullets (•) render cleanly.
fn map_symbol_font_text(text: &str, font_family: Option<&str>) -> String {
    let lower = font_family.unwrap_or("").trim().to_ascii_lowercase();
    let is_wingdings = lower == "wingdings";
    let is_wingdings2 = lower == "wingdings 2";
    let is_wingdings3 = lower == "wingdings 3";
    let is_webdings = lower == "webdings";
    let is_symbol = lower == "symbol";

    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        let cp = ch as u32;
        let is_pua = (0xF020..=0xF0FF).contains(&cp);
        if !is_pua && !is_wingdings && !is_wingdings2 && !is_wingdings3 && !is_webdings && !is_symbol {
            out.push(ch);
            continue;
        }
        let b = if is_pua { (cp - 0xF000) as u8 } else if cp <= 0xFF { cp as u8 } else {
            out.push(ch);
            continue;
        };

        let mapped = if is_wingdings2 {
            match b {
                0x50 => '✓',
                0x51 => '✕',
                0x52 => '☑',
                0x53 => '☒',
                0x97 | 0x98 | 0x99 | 0x9A => '●',
                0xA2 | 0xA3 => '■',
                0xA6 | 0xA7 => '◆',
                0xE8 | 0xE9 | 0xEA | 0xEB | 0xEC | 0xED | 0xEE => '★',
                0xEF => '☆',
                _ => ch,
            }
        } else if is_wingdings3 {
            match b {
                0x70 | 0x71 => '▲',
                0x72 | 0x73 => '▼',
                0x74 | 0x75 => '◀',
                0x76 | 0x77 => '▶',
                0x21..=0x2F => '➔',
                _ => ch,
            }
        } else if is_webdings {
            match b {
                0x33 => '◀',
                0x34 => '▶',
                0x35 => '▲',
                0x36 => '▼',
                0x61 => '✓',
                0x63 => '■',
                0x67 => '■',
                0x6E => '●',
                0x72 => '✕',
                _ => ch,
            }
        } else if is_symbol {
            match b {
                0xB7 => '•',
                0xAE => '→',
                0xAC => '←',
                0xAD => '↑',
                0xAF => '↓',
                0xD7 => '×',
                0xB1 => '±',
                0xA3 => '≤',
                0xB3 => '≥',
                0xB9 => '≠',
                _ => ch,
            }
        } else {
            // Wingdings (and generic F0xx PUA fallback)
            match b {
                0x6C => '●',
                0x6D => '○',
                0x6E => '■',
                0x6F | 0x70 | 0x71 | 0x72 => '□',
                0x73 | 0x74 | 0x75 => '◆',
                0x76 => '❖',
                0x77 => '◆',
                0x9F => '•',
                0xA1 => '○',
                0xA7 => '■',
                0xA8 => '□',
                0xAA | 0xAB | 0xAC | 0xAD | 0xAE | 0xB5 => '★',
                0xB6 => '☆',
                0xD8 => '➢',
                0xD9 => '➣',
                0xDA => '➤',
                0xDF => '←',
                0xE0 => '→',
                0xE1 => '↑',
                0xE2 => '↓',
                0xE7 => '⬅',
                0xE8 => '➡',
                0xE9 => '⬆',
                0xEA => '⬇',
                0xEF => '⇦',
                0xF0 => '⇨',
                0xF1 => '⇧',
                0xF2 => '⇩',
                0xFB => '✗',
                0xFC => '✓',
                0xFD => '☒',
                0xFE => '☑',
                _ => if is_pua { '★' } else { ch },
            }
        };
        out.push(mapped);
    }
    out
}

fn apply_ooxml_color_mods(base_hex: &str, el: &str) -> String {
    let clean = base_hex.trim_start_matches('#');
    if clean.len() != 6 {
        return base_hex.to_string();
    }
    let mut r = u8::from_str_radix(&clean[0..2], 16).unwrap_or(0) as f64;
    let mut g = u8::from_str_radix(&clean[2..4], 16).unwrap_or(0) as f64;
    let mut b = u8::from_str_radix(&clean[4..6], 16).unwrap_or(0) as f64;

    if let Some(tint) = iter_elements(el, "a:tint")
        .first()
        .and_then(|e| get_attr(e, "val"))
        .and_then(|s| s.parse::<f64>().ok())
        .map(|x| (x / 100000.0).clamp(0.0, 1.0))
    {
        r = r * tint + 255.0 * (1.0 - tint);
        g = g * tint + 255.0 * (1.0 - tint);
        b = b * tint + 255.0 * (1.0 - tint);
    }
    if let Some(shade) = iter_elements(el, "a:shade")
        .first()
        .and_then(|e| get_attr(e, "val"))
        .and_then(|s| s.parse::<f64>().ok())
        .map(|x| (x / 100000.0).clamp(0.0, 1.0))
    {
        r *= shade;
        g *= shade;
        b *= shade;
    }
    let lum_mod = iter_elements(el, "a:lumMod")
        .first()
        .and_then(|e| get_attr(e, "val"))
        .and_then(|s| s.parse::<f64>().ok())
        .map(|x| x / 100000.0);
    let lum_off = iter_elements(el, "a:lumOff")
        .first()
        .and_then(|e| get_attr(e, "val"))
        .and_then(|s| s.parse::<f64>().ok())
        .map(|x| x / 100000.0);
    if lum_mod.is_some() || lum_off.is_some() {
        let lm = lum_mod.unwrap_or(1.0);
        let lo = lum_off.unwrap_or(0.0);
        r = (r * lm + 255.0 * lo).clamp(0.0, 255.0);
        g = (g * lm + 255.0 * lo).clamp(0.0, 255.0);
        b = (b * lm + 255.0 * lo).clamp(0.0, 255.0);
    }

    format!(
        "#{:02X}{:02X}{:02X}",
        r.round().clamp(0.0, 255.0) as u8,
        g.round().clamp(0.0, 255.0) as u8,
        b.round().clamp(0.0, 255.0) as u8
    )
}

fn resolve_preset_color(name: &str) -> Option<&'static str> {
    match name.to_ascii_lowercase().as_str() {
        "black" => Some("#000000"),
        "white" => Some("#FFFFFF"),
        "red" => Some("#FF0000"),
        "darkred" | "dkred" => Some("#8B0000"),
        "blue" => Some("#0000FF"),
        "darkblue" | "dkblue" => Some("#00008B"),
        "green" => Some("#008000"),
        "darkgreen" | "dkgreen" => Some("#006400"),
        "yellow" => Some("#FFFF00"),
        "orange" => Some("#FFA500"),
        "gray" | "grey" => Some("#808080"),
        "darkgray" | "dkgray" | "darkgrey" => Some("#595959"),
        "lightgray" | "ltgray" | "lightgrey" => Some("#D3D3D3"),
        "silver" => Some("#C0C0C0"),
        _ => None,
    }
}

fn resolve_scheme_color(name: &str, theme_colors: &[String]) -> Option<String> {
    let idx = match name {
        "lt1" | "bg1" => 0,
        "dk1" | "tx1" => 1,
        "lt2" | "bg2" => 2,
        "dk2" | "tx2" => 3,
        "accent1" => 4,
        "accent2" => 5,
        "accent3" => 6,
        "accent4" => 7,
        "accent5" => 8,
        "accent6" => 9,
        "hlink" => 10,
        "folHlink" => 11,
        _ => return None,
    };
    theme_colors.get(idx).cloned()
}

fn extract_drawing_color(xml_sec: &str, theme_colors: &[String]) -> Option<String> {
    if let Some(el) = iter_elements(xml_sec, "a:srgbClr").first() {
        if let Some(v) = get_attr(el, "val") {
            if v.len() == 6 {
                return Some(apply_ooxml_color_mods(&format!("#{}", v), el));
            }
        }
    }
    if let Some(el) = iter_elements(xml_sec, "a:schemeClr").first() {
        if let Some(v) = get_attr(el, "val") {
            if let Some(base) = resolve_scheme_color(v, theme_colors) {
                return Some(apply_ooxml_color_mods(&base, el));
            }
        }
    }
    if let Some(el) = iter_elements(xml_sec, "a:sysClr").first() {
        if let Some(last_clr) = get_attr(el, "lastClr") {
            if last_clr.len() == 6 {
                return Some(apply_ooxml_color_mods(&format!("#{}", last_clr), el));
            }
        }
        if let Some(v) = get_attr(el, "val") {
            let base = if v.eq_ignore_ascii_case("window") { "#FFFFFF" } else { "#000000" };
            return Some(apply_ooxml_color_mods(base, el));
        }
    }
    if let Some(el) = iter_elements(xml_sec, "a:prstClr").first() {
        if let Some(v) = get_attr(el, "val") {
            if let Some(base) = resolve_preset_color(v) {
                return Some(apply_ooxml_color_mods(base, el));
            }
        }
    }
    None
}

fn parse_chart_line_style(xml_sec: &str, theme_colors: &[String]) -> Option<ExcelChartLineStyle> {
    let sp_pr = extract_section(xml_sec, "c:spPr")?;
    let ln = iter_elements(sp_pr, "a:ln").into_iter().next()?;
    if ln.contains("<a:noFill") {
        return Some(ExcelChartLineStyle {
            visible: false,
            color: None,
            width_px: None,
            dash: None,
        });
    }
    let width_px = get_attr(ln, "w")
        .and_then(|s| s.parse::<f32>().ok())
        .map(|emu| (emu / 9525.0).clamp(0.5, 5.0));
    let color = extract_section(ln, "a:solidFill")
        .and_then(|sf| extract_drawing_color(sf, theme_colors));
    let dash = iter_elements(ln, "a:prstDash")
        .first()
        .and_then(|d| get_attr(d, "val"))
        .map(|s| s.to_string());
    Some(ExcelChartLineStyle {
        visible: true,
        color,
        width_px,
        dash,
    })
}

fn parse_chart_xml(chart_xml: &str, theme_colors: &[String]) -> Option<ExcelChartInfo> {
    let chart_type = if chart_xml.contains("<c:barChart") || chart_xml.contains("<c:bar3DChart") {
        let is_horizontal = iter_elements(chart_xml, "c:barDir")
            .first()
            .and_then(|el| get_attr(el, "val"))
            == Some("bar");
        if is_horizontal { "bar" } else { "column" }
    } else if chart_xml.contains("<c:lineChart") || chart_xml.contains("<c:line3DChart") {
        "line"
    } else if chart_xml.contains("<c:doughnutChart") {
        "doughnut"
    } else if chart_xml.contains("<c:pieChart") || chart_xml.contains("<c:pie3DChart") {
        "pie"
    } else if chart_xml.contains("<c:areaChart") || chart_xml.contains("<c:area3DChart") {
        "area"
    } else if chart_xml.contains("<c:scatterChart") {
        "scatter"
    } else {
        "column"
    }
    .to_string();

    let extract_tx_font_pt = |xml_sec: &str| -> Option<f32> {
        // OOXML chart font size is in hundredths of a point (e.g. sz="1400" -> 14.0 pt)
        for tag in ["a:rPr", "a:defRPr"] {
            for el in iter_elements(xml_sec, tag) {
                if let Some(sz_s) = get_attr(el, "sz") {
                    if let Ok(hundredths) = sz_s.parse::<f32>() {
                        if hundredths > 0.0 {
                            return Some(hundredths / 100.0);
                        }
                    }
                }
            }
        }
        None
    };

    let extract_tx_bold = |xml_sec: &str| -> Option<bool> {
        for tag in ["a:rPr", "a:defRPr"] {
            for el in iter_elements(xml_sec, tag) {
                if let Some(b) = get_attr(el, "b") {
                    return Some(b == "1" || b == "true");
                }
            }
        }
        None
    };

    let extract_tx_color = |xml_sec: &str| -> Option<String> {
        for tag in ["a:rPr", "a:defRPr"] {
            for el in iter_elements(xml_sec, tag) {
                if let Some(sf) = extract_section(el, "a:solidFill") {
                    if let Some(c) = extract_drawing_color(sf, theme_colors) {
                        return Some(c);
                    }
                }
            }
        }
        None
    };

    let title_sec = extract_section(chart_xml, "c:title");
    let title = title_sec
        .map(|t_sec| extract_tag_text_values(t_sec, "a:t").join(""))
        .unwrap_or_default()
        .trim()
        .to_string();
    let title_font_size = title_sec.and_then(extract_tx_font_pt);
    let title_color = title_sec.and_then(extract_tx_color);

    let cat_ax = extract_section(chart_xml, "c:catAx")
        .or_else(|| extract_section(chart_xml, "c:dateAx"));
    let val_ax = extract_section(chart_xml, "c:valAx");

    let reverse_categories = cat_ax
        .and_then(|ax| iter_elements(ax, "c:orientation").into_iter().next())
        .and_then(|el| get_attr(el, "val"))
        == Some("maxMin");

    let reverse_values = val_ax
        .and_then(|ax| iter_elements(ax, "c:orientation").into_iter().next())
        .and_then(|el| get_attr(el, "val"))
        == Some("maxMin");

    let show_cat_axis = cat_ax
        .map(|ax| {
            iter_elements(ax, "c:delete")
                .first()
                .and_then(|el| get_attr(el, "val"))
                != Some("1")
        })
        .unwrap_or(true);

    let show_val_axis = val_ax
        .map(|ax| {
            iter_elements(ax, "c:delete")
                .first()
                .and_then(|el| get_attr(el, "val"))
                != Some("1")
        })
        .unwrap_or(true);

    let val_min = val_ax
        .and_then(|ax| iter_elements(ax, "c:min").into_iter().next())
        .and_then(|el| get_attr(el, "val"))
        .and_then(|s| s.parse::<f64>().ok());

    let val_max = val_ax
        .and_then(|ax| iter_elements(ax, "c:max").into_iter().next())
        .and_then(|el| get_attr(el, "val"))
        .and_then(|s| s.parse::<f64>().ok());

    let val_major_unit = val_ax
        .and_then(|ax| iter_elements(ax, "c:majorUnit").into_iter().next())
        .and_then(|el| get_attr(el, "val"))
        .and_then(|s| s.parse::<f64>().ok())
        .filter(|u| *u > 0.0);

    let val_minor_unit = val_ax
        .and_then(|ax| iter_elements(ax, "c:minorUnit").into_iter().next())
        .and_then(|el| get_attr(el, "val"))
        .and_then(|s| s.parse::<f64>().ok())
        .filter(|u| *u > 0.0);

    let val_disp_unit = val_ax
        .and_then(|ax| extract_section(ax, "c:dispUnits"))
        .and_then(|du| iter_elements(du, "c:builtInUnit").into_iter().next())
        .and_then(|el| get_attr(el, "val"))
        .map(|s| s.to_string());

    // Value axis numFmt: check <c:valAx><c:numFmt>, fallback to series <c:val><c:numCache><c:formatCode>
    let mut val_num_fmt = val_ax
        .and_then(|ax| iter_elements(ax, "c:numFmt").into_iter().next())
        .and_then(|el| get_attr(el, "formatCode"))
        .map(unescape_xml_entities)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("General"));

    if val_num_fmt.is_none() {
        val_num_fmt = extract_section(chart_xml, "c:val")
            .and_then(|v| extract_tag_text_values(v, "c:formatCode").into_iter().next())
            .map(|s| unescape_xml_entities(&s))
            .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("General"));
    }

    let mut cat_num_fmt = cat_ax
        .and_then(|ax| iter_elements(ax, "c:numFmt").into_iter().next())
        .and_then(|el| get_attr(el, "formatCode"))
        .map(unescape_xml_entities)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("General"));

    if cat_num_fmt.is_none() {
        cat_num_fmt = extract_section(chart_xml, "c:cat")
            .and_then(|c| extract_tag_text_values(c, "c:formatCode").into_iter().next())
            .map(|s| unescape_xml_entities(&s))
            .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("General"));
    }

    let val_title_sec = val_ax.and_then(|ax| extract_section(ax, "c:title"));
    let val_axis_title = val_title_sec
        .map(|t| extract_tag_text_values(t, "a:t").join("").trim().to_string())
        .filter(|s| !s.is_empty());
    let val_title_font_size = val_title_sec.and_then(extract_tx_font_pt);

    let cat_title_sec = cat_ax.and_then(|ax| extract_section(ax, "c:title"));
    let cat_axis_title = cat_title_sec
        .map(|t| extract_tag_text_values(t, "a:t").join("").trim().to_string())
        .filter(|s| !s.is_empty());
    let cat_title_font_size = cat_title_sec.and_then(extract_tx_font_pt);

    let val_tx_pr = val_ax.and_then(|ax| extract_section(ax, "c:txPr"));
    let cat_tx_pr = cat_ax.and_then(|ax| extract_section(ax, "c:txPr"));

    let val_axis_font_size = val_tx_pr.and_then(extract_tx_font_pt);
    let cat_axis_font_size = cat_tx_pr.and_then(extract_tx_font_pt);
    let val_axis_color = val_tx_pr.and_then(extract_tx_color);
    let cat_axis_color = cat_tx_pr.and_then(extract_tx_color);
    let val_axis_bold = val_tx_pr.and_then(extract_tx_bold);
    let cat_axis_bold = cat_tx_pr.and_then(extract_tx_bold);
    let cat_label_rot = cat_tx_pr
        .and_then(|tx| iter_elements(tx, "a:bodyPr").into_iter().next())
        .and_then(|bp| get_attr(bp, "rot"))
        .and_then(|s| s.parse::<f32>().ok())
        .map(|r| r / 60000.0);

    let val_tick_lbl_pos = val_ax
        .and_then(|ax| iter_elements(ax, "c:tickLblPos").into_iter().next())
        .and_then(|el| get_attr(el, "val"))
        .map(|s| s.to_string());
    let cat_tick_lbl_pos = cat_ax
        .and_then(|ax| iter_elements(ax, "c:tickLblPos").into_iter().next())
        .and_then(|el| get_attr(el, "val"))
        .map(|s| s.to_string());

    let val_major_tick = val_ax
        .and_then(|ax| iter_elements(ax, "c:majorTickMark").into_iter().next())
        .and_then(|el| get_attr(el, "val"))
        .map(|s| s.to_string());
    let cat_major_tick = cat_ax
        .and_then(|ax| iter_elements(ax, "c:majorTickMark").into_iter().next())
        .and_then(|el| get_attr(el, "val"))
        .map(|s| s.to_string());

    let val_axis_line = val_ax.and_then(|ax| parse_chart_line_style(ax, theme_colors));
    let cat_axis_line = cat_ax.and_then(|ax| parse_chart_line_style(ax, theme_colors));
    let major_grid_line = val_ax
        .and_then(|ax| extract_section(ax, "c:majorGridlines"))
        .and_then(|gl| parse_chart_line_style(gl, theme_colors));
    let minor_grid_line = val_ax
        .and_then(|ax| extract_section(ax, "c:minorGridlines"))
        .and_then(|gl| parse_chart_line_style(gl, theme_colors));
    let cat_grid_line = cat_ax
        .and_then(|ax| extract_section(ax, "c:majorGridlines"))
        .and_then(|gl| parse_chart_line_style(gl, theme_colors));

    let legend_sec = extract_section(chart_xml, "c:legend");
    let legend_font_size = legend_sec
        .and_then(|lg| extract_section(lg, "c:txPr"))
        .and_then(extract_tx_font_pt);

    let show_major_gridlines = val_ax
        .map(|ax| ax.contains("majorGridlines"))
        .unwrap_or(true);
    let show_minor_gridlines = val_ax
        .map(|ax| ax.contains("minorGridlines"))
        .unwrap_or(false);
    let show_cat_gridlines = cat_ax
        .map(|ax| ax.contains("majorGridlines"))
        .unwrap_or(false);
    let show_cat_minor_gridlines = cat_ax
        .map(|ax| ax.contains("minorGridlines"))
        .unwrap_or(false);
    let show_legend = chart_xml.contains("<c:legend");

    let parse_indexed_points = |sec: &str| -> Vec<String> {
        let pts = iter_elements(sec, "c:pt");
        if pts.is_empty() {
            return extract_tag_text_values(sec, "c:v");
        }
        let mut indexed: Vec<(usize, String)> = Vec::with_capacity(pts.len());
        for (fallback_idx, pt) in pts.into_iter().enumerate() {
            let idx = get_attr(pt, "idx")
                .and_then(|s| s.parse::<usize>().ok())
                .unwrap_or(fallback_idx);
            let val = extract_tag_text_values(pt, "c:v").into_iter().next().unwrap_or_default();
            indexed.push((idx, val));
        }
        indexed.sort_by_key(|(idx, _)| *idx);
        indexed.into_iter().map(|(_, v)| v).collect()
    };

    let mut series_list: Vec<ExcelChartSeries> = Vec::new();
    for (idx, ser_xml) in iter_elements(chart_xml, "c:ser").into_iter().enumerate() {
        let name = extract_section(ser_xml, "c:tx")
            .and_then(|tx| extract_tag_text_values(tx, "c:v").into_iter().next())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| format!("Series {}", idx + 1));

        let cat_section = extract_section(ser_xml, "c:cat")
            .or_else(|| extract_section(ser_xml, "c:xVal"));
        let categories: Vec<String> = cat_section
            .map(parse_indexed_points)
            .unwrap_or_default();

        let val_section = extract_section(ser_xml, "c:val")
            .or_else(|| extract_section(ser_xml, "c:yVal"));
        let values: Vec<f64> = val_section
            .map(|vs| {
                parse_indexed_points(vs)
                    .into_iter()
                    .map(|v| v.trim().parse::<f64>().unwrap_or(0.0))
                    .collect()
            })
            .unwrap_or_default();

        let color = extract_section(ser_xml, "c:spPr")
            .and_then(|sp| iter_elements(sp, "a:srgbClr").into_iter().next())
            .and_then(|c| get_attr(c, "val"))
            .filter(|v| v.len() == 6)
            .map(|v| format!("#{}", v));

        if !values.is_empty() {
            series_list.push(ExcelChartSeries {
                name,
                categories,
                values,
                color,
            });
        }
    }

    if series_list.is_empty() {
        return None;
    }

    Some(ExcelChartInfo {
        chart_type,
        title,
        series: series_list,
        reverse_categories,
        reverse_values,
        val_min,
        val_max,
        val_major_unit,
        val_minor_unit,
        val_num_fmt,
        cat_num_fmt,
        val_disp_unit,
        val_axis_title,
        cat_axis_title,
        show_val_axis,
        show_cat_axis,
        show_major_gridlines,
        show_minor_gridlines,
        show_cat_gridlines,
        show_cat_minor_gridlines,
        show_legend,
        title_font_size,
        val_axis_font_size,
        cat_axis_font_size,
        val_title_font_size,
        cat_title_font_size,
        legend_font_size,
        title_color,
        val_axis_color,
        cat_axis_color,
        val_axis_bold,
        cat_axis_bold,
        cat_label_rot,
        val_tick_lbl_pos,
        cat_tick_lbl_pos,
        val_major_tick,
        cat_major_tick,
        val_axis_line,
        cat_axis_line,
        major_grid_line,
        minor_grid_line,
        cat_grid_line,
    })
}

fn parse_shape_or_connector(
    el_xml: &str,
    is_connector: bool,
    theme_colors: &[String],
) -> Option<ExcelShapeInfo> {
    let sp_pr = extract_section(el_xml, "xdr:spPr")
        .or_else(|| extract_section(el_xml, "a:spPr"))
        .unwrap_or("");
    let style_sec = extract_section(el_xml, "xdr:style").unwrap_or("");

    let prst_geom = iter_elements(sp_pr, "a:prstGeom")
        .first()
        .and_then(|el| get_attr(el, "prst"))
        .map(|s| s.to_string())
        .unwrap_or_else(|| if is_connector { "line".to_string() } else { "rect".to_string() });

    // Transform: rotation, flipH, flipV
    let mut rot_deg: Option<f32> = None;
    let mut flip_h = false;
    let mut flip_v = false;
    if let Some(xfrm) = iter_elements(sp_pr, "a:xfrm").first() {
        if let Some(rot_raw) = get_attr(xfrm, "rot").and_then(|s| s.parse::<f32>().ok()) {
            let deg = rot_raw / 60000.0;
            if deg.abs() > 0.5 {
                rot_deg = Some(deg);
            }
        }
        flip_h = get_attr(xfrm, "flipH") == Some("1") || get_attr(xfrm, "flipH") == Some("true");
        flip_v = get_attr(xfrm, "flipV") == Some("1") || get_attr(xfrm, "flipV") == Some("true");
    }

    // Fill: check spPr first (outside <a:ln>), then fallback to <xdr:style><a:fillRef>
    let sp_pr_without_ln = if let Some(ln_start) = sp_pr.find("<a:ln") {
        let ln_end = sp_pr[ln_start..]
            .find("</a:ln>")
            .map(|e| ln_start + e + 7)
            .unwrap_or(sp_pr.len());
        format!("{}{}", &sp_pr[..ln_start], &sp_pr[ln_end..])
    } else {
        sp_pr.to_string()
    };

    let mut no_fill = is_connector || sp_pr_without_ln.contains("<a:noFill");
    let mut fill_color = if no_fill {
        None
    } else if let Some(sf) = extract_section(&sp_pr_without_ln, "a:solidFill") {
        extract_drawing_color(sf, theme_colors)
    } else if let Some(gf) = extract_section(&sp_pr_without_ln, "a:gradFill") {
        // Fallback for gradient-filled shapes: use first gradient stop color
        extract_drawing_color(gf, theme_colors)
    } else {
        None
    };

    if !no_fill && fill_color.is_none() {
        if let Some(fill_ref) = extract_section(style_sec, "a:fillRef") {
            let idx = get_attr(fill_ref, "idx").unwrap_or("0");
            if idx == "0" {
                no_fill = true;
            } else {
                fill_color = extract_drawing_color(fill_ref, theme_colors);
            }
        }
    }

    // Stroke (<a:ln>) + arrowheads (<a:headEnd>, <a:tailEnd>)
    let mut no_stroke = false;
    let mut stroke_color: Option<String> = None;
    let mut stroke_width_px: Option<f32> = None;
    let mut stroke_dash: Option<String> = None;
    let mut head_end: Option<String> = None;
    let mut tail_end: Option<String> = None;

    if let Some(ln_sec) = extract_section(sp_pr, "a:ln") {
        if ln_sec.contains("<a:noFill") {
            no_stroke = true;
        } else {
            if let Some(w_emu) = get_attr(ln_sec, "w").and_then(|s| s.parse::<f32>().ok()) {
                stroke_width_px = Some((w_emu / 9525.0).clamp(0.75, 8.0));
            }
            if let Some(sf) = extract_section(ln_sec, "a:solidFill") {
                stroke_color = extract_drawing_color(sf, theme_colors);
            }
            if let Some(dash_el) = iter_elements(ln_sec, "a:prstDash").first() {
                if let Some(v) = get_attr(dash_el, "val") {
                    stroke_dash = Some(v.to_string());
                }
            }
            if let Some(he) = iter_elements(ln_sec, "a:headEnd").first() {
                if let Some(t) = get_attr(he, "type") {
                    if t != "none" {
                        head_end = Some(t.to_string());
                    }
                }
            }
            if let Some(te) = iter_elements(ln_sec, "a:tailEnd").first() {
                if let Some(t) = get_attr(te, "type") {
                    if t != "none" {
                        tail_end = Some(t.to_string());
                    }
                }
            }
        }
    }
    if !no_stroke && stroke_color.is_none() {
        if let Some(ln_ref) = extract_section(style_sec, "a:lnRef") {
            let idx = get_attr(ln_ref, "idx").unwrap_or("0");
            if idx == "0" && !is_connector {
                no_stroke = true;
            } else {
                stroke_color = extract_drawing_color(ln_ref, theme_colors);
            }
        }
    }

    // Helper to extract run properties from <a:rPr> or <a:defRPr>
    #[derive(Clone, Default)]
    struct RunProps {
        size: Option<f32>,
        bold: Option<bool>,
        italic: Option<bool>,
        underline: Option<bool>,
        strike: Option<bool>,
        color: Option<String>,
        font_family: Option<String>,
        sym_font: Option<String>,
    }

    let parse_run_props = |el: &str| -> RunProps {
        let mut rp = RunProps::default();
        if let Some(sz) = get_attr(el, "sz").and_then(|s| s.parse::<f32>().ok()) {
            rp.size = Some((sz / 100.0).clamp(6.0, 96.0));
        }
        if let Some(b) = get_attr(el, "b") {
            rp.bold = Some(b == "1" || b == "true");
        }
        if let Some(it) = get_attr(el, "i") {
            rp.italic = Some(it == "1" || it == "true");
        }
        if let Some(u) = get_attr(el, "u") {
            rp.underline = Some(u != "none");
        }
        if let Some(st) = get_attr(el, "strike") {
            rp.strike = Some(st != "noStrike");
        }
        if let Some(sf) = extract_section(el, "a:solidFill") {
            rp.color = extract_drawing_color(sf, theme_colors);
        }
        // Keep <a:sym> separate so a lingering Wingdings <a:sym> never overrides normal Latin text!
        if let Some(sym_el) = iter_elements(el, "a:sym").into_iter().next() {
            if let Some(tf) = get_attr(sym_el, "typeface") {
                let clean = tf.trim();
                if !clean.is_empty() && !clean.starts_with('+') {
                    rp.sym_font = Some(clean.to_string());
                }
            }
        }
        // Extract primary text typeface from <a:latin>, <a:ea>, or <a:cs>
        for ftag in ["a:latin", "a:ea", "a:cs"] {
            if let Some(fel) = iter_elements(el, ftag).into_iter().next() {
                if let Some(tf) = get_attr(fel, "typeface") {
                    let clean = tf.trim();
                    if !clean.is_empty() && !clean.starts_with('+') {
                        rp.font_family = Some(clean.to_string());
                        break;
                    }
                }
            }
        }
        rp
    };

    // Text body (<xdr:txBody>) — preserve per-paragraph alignment, bullets, and per-run rich formatting
    let mut text: Option<String> = None;
    let mut rich_paragraphs: Vec<ExcelShapeParagraph> = Vec::new();
    let mut text_color: Option<String> = None;
    let mut font_size: Option<f32> = None;
    let mut bold: Option<bool> = None;
    let mut align_h: Option<String> = None;
    let mut align_v: Option<String> = None;

    let style_font_color = extract_section(style_sec, "a:fontRef")
        .and_then(|fr| extract_drawing_color(fr, theme_colors));

    if let Some(tx_body) = extract_section(el_xml, "xdr:txBody") {
        if let Some(body_pr) = iter_elements(tx_body, "a:bodyPr").first() {
            align_v = match get_attr(body_pr, "anchor") {
                Some("t") => Some("top".to_string()),
                Some("b") => Some("bottom".to_string()),
                Some("ctr") => Some("center".to_string()),
                _ => None,
            };
        }

        // Shape-level default run props from <a:lstStyle><a:lvl1pPr><a:defRPr>
        let shape_def_rp = extract_section(tx_body, "a:lstStyle")
            .and_then(|ls| iter_elements(ls, "a:defRPr").into_iter().next())
            .map(parse_run_props)
            .unwrap_or_default();

        if shape_def_rp.size.is_some() {
            font_size = shape_def_rp.size;
        }
        if shape_def_rp.color.is_some() {
            text_color = shape_def_rp.color.clone();
        }
        if shape_def_rp.bold.is_some() {
            bold = shape_def_rp.bold;
        }

        let mut plain_paragraphs: Vec<String> = Vec::new();
        for p in iter_elements(tx_body, "a:p") {
            let p_pr_el = iter_elements(p, "a:pPr").into_iter().next();
            let p_align = p_pr_el.and_then(|p_pr| match get_attr(p_pr, "algn") {
                Some("l") => Some("left".to_string()),
                Some("ctr") => Some("center".to_string()),
                Some("r") => Some("right".to_string()),
                _ => None,
            });
            if align_h.is_none() {
                align_h = p_align.clone();
            }

            let para_def_rp = p_pr_el
                .and_then(|p_pr| iter_elements(p_pr, "a:defRPr").into_iter().next())
                .map(parse_run_props)
                .unwrap_or_default();

            let mut runs: Vec<ExcelShapeTextRun> = Vec::new();
            let mut p_plain = String::new();

            // Optional bullet prefix (<a:pPr><a:buChar char="..."/>)
            if let Some(p_pr) = p_pr_el {
                if !p_pr.contains("<a:buNone") {
                    if let Some(bu_char_el) = iter_elements(p_pr, "a:buChar").into_iter().next() {
                        if let Some(raw_ch) = get_attr(bu_char_el, "char") {
                            let bu_font = iter_elements(p_pr, "a:buFont")
                                .into_iter()
                                .next()
                                .and_then(|f| get_attr(f, "typeface"));
                            let decoded_bu = decode_xml_entities(raw_ch);
                            let mapped_bu = map_symbol_font_text(&decoded_bu, bu_font);
                            let bu_color = extract_section(p_pr, "a:buClr")
                                .and_then(|bc| extract_drawing_color(bc, theme_colors))
                                .or_else(|| para_def_rp.color.clone())
                                .or_else(|| shape_def_rp.color.clone())
                                .or_else(|| style_font_color.clone());
                            let prefix = format!("{} ", mapped_bu);
                            p_plain.push_str(&prefix);
                            runs.push(ExcelShapeTextRun {
                                text: prefix,
                                color: bu_color,
                                font_family: None,
                                font_size: para_def_rp.size.or(shape_def_rp.size),
                                bold: Some(false),
                                italic: Some(false),
                                underline: None,
                                strike: None,
                            });
                        }
                    }
                }
            }

            for r_el in iter_elements(p, "a:r") {
                let raw_run_text = extract_tag_text_values(r_el, "a:t").join("");
                if raw_run_text.is_empty() {
                    continue;
                }

                let rp = iter_elements(r_el, "a:rPr")
                    .into_iter()
                    .next()
                    .map(parse_run_props)
                    .unwrap_or_default();

                let eff_font = rp
                    .font_family
                    .or_else(|| para_def_rp.font_family.clone())
                    .or_else(|| shape_def_rp.font_family.clone());
                let eff_sym_font = rp
                    .sym_font
                    .or_else(|| para_def_rp.sym_font.clone())
                    .or_else(|| shape_def_rp.sym_font.clone());
                let eff_size = rp.size.or(para_def_rp.size).or(shape_def_rp.size);
                let eff_bold = rp.bold.or(para_def_rp.bold).or(shape_def_rp.bold);
                let eff_italic = rp.italic.or(para_def_rp.italic).or(shape_def_rp.italic);
                let eff_color = rp
                    .color
                    .or_else(|| para_def_rp.color.clone())
                    .or_else(|| shape_def_rp.color.clone())
                    .or_else(|| style_font_color.clone());

                // Only pass sym_font to map_symbol_font_text if the run actually contains PUA (0xF0xx)
                // or if <a:latin> itself is explicitly a symbol font (Wingdings/Webdings/Symbol).
                let has_pua = raw_run_text.chars().any(|c| (0xF020..=0xF0FF).contains(&(c as u32)));
                let map_font_hint = if has_pua {
                    eff_sym_font.as_deref().or(eff_font.as_deref())
                } else {
                    eff_font.as_deref()
                };
                let mapped_text = map_symbol_font_text(&raw_run_text, map_font_hint);
                // If we remapped a symbol font (Wingdings/Webdings/Symbol) to standard Unicode,
                // don't force the legacy symbol font face in CSS (so Unicode ★ renders cleanly!)
                let css_font = eff_font.filter(|f| {
                    let fl = f.to_ascii_lowercase();
                    fl != "wingdings" && fl != "wingdings 2" && fl != "wingdings 3" && fl != "webdings" && fl != "symbol"
                });

                p_plain.push_str(&mapped_text);
                runs.push(ExcelShapeTextRun {
                    text: mapped_text,
                    color: eff_color,
                    font_family: css_font,
                    font_size: eff_size,
                    bold: eff_bold,
                    italic: eff_italic,
                    underline: rp.underline,
                    strike: rp.strike,
                });
            }

            // Fallback if text is inside <a:fld> (fields) rather than <a:r>
            if runs.is_empty() {
                let fld_text = extract_tag_text_values(p, "a:t").join("");
                if !fld_text.is_empty() {
                    p_plain.push_str(&fld_text);
                    runs.push(ExcelShapeTextRun {
                        text: fld_text,
                        color: para_def_rp
                            .color
                            .or_else(|| shape_def_rp.color.clone())
                            .or_else(|| style_font_color.clone()),
                        font_family: para_def_rp.font_family.or_else(|| shape_def_rp.font_family.clone()),
                        font_size: para_def_rp.size.or(shape_def_rp.size),
                        bold: para_def_rp.bold.or(shape_def_rp.bold),
                        italic: para_def_rp.italic.or(shape_def_rp.italic),
                        underline: None,
                        strike: None,
                    });
                }
            }

            plain_paragraphs.push(p_plain);
            rich_paragraphs.push(ExcelShapeParagraph {
                align_h: p_align,
                runs,
            });
        }
        let joined = plain_paragraphs.join("\n");
        if !joined.trim().is_empty() {
            text = Some(joined);
        } else {
            rich_paragraphs.clear();
        }
    }

    if text.is_some() && text_color.is_none() {
        text_color = style_font_color;
    }

    // Skip completely empty invisible shapes (e.g. hidden form-control placeholders)
    if no_fill && no_stroke && text.is_none() && !is_connector {
        return None;
    }

    Some(ExcelShapeInfo {
        shape_kind: if is_connector { "cxn".to_string() } else { "sp".to_string() },
        prst_geom,
        text,
        paragraphs: rich_paragraphs,
        fill_color,
        no_fill,
        stroke_color,
        stroke_width_px,
        stroke_dash,
        no_stroke,
        text_color,
        font_size,
        bold,
        align_h,
        align_v,
        rot_deg,
        flip_h,
        flip_v,
        head_end,
        tail_end,
        rel_x: None,
        rel_y: None,
        rel_w: None,
        rel_h: None,
        children: Vec::new(),
    })
}

fn extract_xfrm_box(xml: &str) -> Option<(f32, f32, f32, f32)> {
    let xfrm = extract_section(xml, "a:xfrm")?;
    let off = iter_elements(xfrm, "a:off").into_iter().next()?;
    let ext = iter_elements(xfrm, "a:ext").into_iter().next()?;
    let x = get_attr(off, "x")?.parse::<f32>().ok()?;
    let y = get_attr(off, "y")?.parse::<f32>().ok()?;
    let w = get_attr(ext, "cx")?.parse::<f32>().ok()?;
    let h = get_attr(ext, "cy")?.parse::<f32>().ok()?;
    Some((x, y, w, h))
}

fn parse_group_shape(grp_xml: &str, theme_colors: &[String]) -> Option<ExcelShapeInfo> {
    let grp_sp_pr = extract_section(grp_xml, "xdr:grpSpPr").unwrap_or("");
    let xfrm = extract_section(grp_sp_pr, "a:xfrm").unwrap_or("");
    let ch_off = iter_elements(xfrm, "a:chOff").into_iter().next().unwrap_or("");
    let ch_ext = iter_elements(xfrm, "a:chExt").into_iter().next().unwrap_or("");
    let ch_x = get_attr(ch_off, "x").and_then(|s| s.parse::<f32>().ok()).unwrap_or(0.0);
    let ch_y = get_attr(ch_off, "y").and_then(|s| s.parse::<f32>().ok()).unwrap_or(0.0);
    let ch_w = get_attr(ch_ext, "cx").and_then(|s| s.parse::<f32>().ok()).unwrap_or(1.0).max(1.0);
    let ch_h = get_attr(ch_ext, "cy").and_then(|s| s.parse::<f32>().ok()).unwrap_or(1.0).max(1.0);

    let mut children = Vec::new();
    for sp in iter_elements(grp_xml, "xdr:sp") {
        if let Some(mut s) = parse_shape_or_connector(sp, false, theme_colors) {
            if let Some(sp_pr) = extract_section(sp, "xdr:spPr") {
                if let Some((x, y, w, h)) = extract_xfrm_box(sp_pr) {
                    s.rel_x = Some(((x - ch_x) / ch_w).clamp(0.0, 1.0));
                    s.rel_y = Some(((y - ch_y) / ch_h).clamp(0.0, 1.0));
                    s.rel_w = Some((w / ch_w).clamp(0.01, 1.0));
                    s.rel_h = Some((h / ch_h).clamp(0.01, 1.0));
                }
            }
            children.push(s);
        }
    }
    for cxn in iter_elements(grp_xml, "xdr:cxnSp") {
        if let Some(mut s) = parse_shape_or_connector(cxn, true, theme_colors) {
            if let Some(sp_pr) = extract_section(cxn, "xdr:spPr") {
                if let Some((x, y, w, h)) = extract_xfrm_box(sp_pr) {
                    s.rel_x = Some(((x - ch_x) / ch_w).clamp(0.0, 1.0));
                    s.rel_y = Some(((y - ch_y) / ch_h).clamp(0.0, 1.0));
                    s.rel_w = Some((w / ch_w).clamp(0.005, 1.0));
                    s.rel_h = Some((h / ch_h).clamp(0.005, 1.0));
                }
            }
            children.push(s);
        }
    }

    if children.is_empty() {
        return None;
    }

    Some(ExcelShapeInfo {
        shape_kind: "group".to_string(),
        prst_geom: "group".to_string(),
        no_fill: true,
        no_stroke: true,
        children,
        ..Default::default()
    })
}

fn extract_sheet_drawings(
    archive: &mut ZipArchive<File>,
    sheet_path: &str,
    row_offset: usize,
    col_offset: usize,
    theme_colors: &[String],
) -> Vec<ExcelFloatingDrawing> {
    let mut results = Vec::new();
    let sheet_file = sheet_path.rsplit('/').next().unwrap_or(sheet_path);
    let sheet_dir = sheet_path.rsplit_once('/').map(|(d, _)| d).unwrap_or("xl/worksheets");
    let sheet_rels_path = format!("{}/_rels/{}.rels", sheet_dir, sheet_file);

    let Some(sheet_rels_xml) = read_zip_string(archive, &sheet_rels_path) else {
        return results;
    };

    let mut drawing_paths = Vec::new();
    for rel in iter_elements(&sheet_rels_xml, "Relationship") {
        let rel_type = get_attr(rel, "Type").unwrap_or("");
        if rel_type.ends_with("/drawing") {
            if let Some(target) = get_attr(rel, "Target") {
                drawing_paths.push(resolve_zip_rel_path(sheet_dir, target));
            }
        }
    }

    for drawing_path in drawing_paths {
        let Some(drawing_xml) = read_zip_string(archive, &drawing_path) else {
            continue;
        };
        let draw_file = drawing_path.rsplit('/').next().unwrap_or(&drawing_path);
        let draw_dir = drawing_path.rsplit_once('/').map(|(d, _)| d).unwrap_or("xl/drawings");
        let draw_rels_path = format!("{}/_rels/{}.rels", draw_dir, draw_file);
        let draw_rels_xml = read_zip_string(archive, &draw_rels_path).unwrap_or_default();

        let mut rel_map: HashMap<String, String> = HashMap::new();
        for rel in iter_elements(&draw_rels_xml, "Relationship") {
            if let (Some(id), Some(target)) = (get_attr(rel, "Id"), get_attr(rel, "Target")) {
                rel_map.insert(id.to_string(), resolve_zip_rel_path(draw_dir, target));
            }
        }

        // Preserve exact XML document order for twoCellAnchor + oneCellAnchor so z-order matches Excel
        let mut anchors_with_pos: Vec<(usize, &str)> = Vec::new();
        for tag in ["xdr:twoCellAnchor", "xdr:oneCellAnchor"] {
            let open_pat = format!("<{}", tag);
            let close_pat = format!("</{}>", tag);
            let mut search_pos = 0usize;
            while let Some(rel) = drawing_xml[search_pos..].find(&open_pat) {
                let start = search_pos + rel;
                let after = start + open_pat.len();
                let next_ch = drawing_xml.as_bytes().get(after).copied();
                if matches!(next_ch, Some(b' ') | Some(b'>') | Some(b'/')) {
                    if let Some(end_rel) = drawing_xml[start..].find(&close_pat) {
                        let end = start + end_rel + close_pat.len();
                        anchors_with_pos.push((start, &drawing_xml[start..end]));
                        search_pos = end;
                        continue;
                    }
                }
                search_pos = after;
            }
        }
        anchors_with_pos.sort_by_key(|(pos, _)| *pos);
        let anchors: Vec<&str> = anchors_with_pos.into_iter().map(|(_, s)| s).collect();

        for anchor in anchors {
            let from_sec = extract_section(anchor, "xdr:from").unwrap_or("");
            let from_col = extract_tag_text_values(from_sec, "xdr:col")
                .first()
                .and_then(|s| s.trim().parse::<usize>().ok())
                .unwrap_or(0);
            let from_row = extract_tag_text_values(from_sec, "xdr:row")
                .first()
                .and_then(|s| s.trim().parse::<usize>().ok())
                .unwrap_or(0);
            let from_col_off_px = extract_tag_text_values(from_sec, "xdr:colOff")
                .first()
                .and_then(|s| s.trim().parse::<f32>().ok())
                .map(|v| (v / 9525.0).max(0.0));
            let from_row_off_px = extract_tag_text_values(from_sec, "xdr:rowOff")
                .first()
                .and_then(|s| s.trim().parse::<f32>().ok())
                .map(|v| (v / 9525.0).max(0.0));

            let (to_row, to_col, to_col_off_px, to_row_off_px, width_px, height_px) =
                if let Some(to_sec) = extract_section(anchor, "xdr:to") {
                    let tc = extract_tag_text_values(to_sec, "xdr:col")
                        .first()
                        .and_then(|s| s.trim().parse::<usize>().ok())
                        .unwrap_or(from_col + 6);
                    let tr = extract_tag_text_values(to_sec, "xdr:row")
                        .first()
                        .and_then(|s| s.trim().parse::<usize>().ok())
                        .unwrap_or(from_row + 12);
                    let tco = extract_tag_text_values(to_sec, "xdr:colOff")
                        .first()
                        .and_then(|s| s.trim().parse::<f32>().ok())
                        .map(|v| (v / 9525.0).max(0.0));
                    let tro = extract_tag_text_values(to_sec, "xdr:rowOff")
                        .first()
                        .and_then(|s| s.trim().parse::<f32>().ok())
                        .map(|v| (v / 9525.0).max(0.0));
                    (tr, tc, tco, tro, None, None)
                } else {
                    let ext = iter_elements(anchor, "xdr:ext").into_iter().next().unwrap_or("");
                    let cx = get_attr(ext, "cx").and_then(|s| s.parse::<f32>().ok()).unwrap_or(4572000.0);
                    let cy = get_attr(ext, "cy").and_then(|s| s.parse::<f32>().ok()).unwrap_or(2743200.0);
                    (
                        from_row,
                        from_col,
                        None,
                        None,
                        Some((cx / 9525.0).clamp(8.0, 1400.0)),
                        Some((cy / 9525.0).clamp(8.0, 1000.0)),
                    )
                };

            let adj_from_r = from_row.saturating_sub(row_offset);
            let adj_from_c = from_col.saturating_sub(col_offset);
            let adj_to_r = to_row.saturating_sub(row_offset).max(adj_from_r);
            let adj_to_c = to_col.saturating_sub(col_offset).max(adj_from_c);

            // 1. Chart (<c:chart r:id="..."/>)
            if let Some(chart_el) = iter_elements(anchor, "c:chart").first() {
                if let Some(rid) = get_attr(chart_el, "r:id").or_else(|| get_attr(chart_el, "id")) {
                    if let Some(chart_path) = rel_map.get(rid) {
                        if let Some(chart_xml) = read_zip_string(archive, chart_path) {
                            if let Some(chart_info) = parse_chart_xml(&chart_xml, theme_colors) {
                                results.push(ExcelFloatingDrawing {
                                    kind: "chart".to_string(),
                                    from_row: adj_from_r,
                                    from_col: adj_from_c,
                                    to_row: adj_to_r.max(adj_from_r + 1),
                                    to_col: adj_to_c.max(adj_from_c + 1),
                                    from_col_off_px,
                                    from_row_off_px,
                                    to_col_off_px,
                                    to_row_off_px,
                                    width_px,
                                    height_px,
                                    image_data_url: None,
                                    image_filter: None,
                                    image_border: None,
                                    chart: Some(chart_info),
                                    shape: None,
                                });
                            }
                        }
                    }
                }
            }
            // 2. Embedded Picture (<xdr:pic> -> <a:blip r:embed="..."/>)
            else if let Some(blip_el) = iter_elements(anchor, "a:blip").first() {
                if let Some(rid) = get_attr(blip_el, "r:embed").or_else(|| get_attr(blip_el, "embed")) {
                    if let Some(img_path) = rel_map.get(rid) {
                        let lower = img_path.to_ascii_lowercase();
                        let mime = if lower.ends_with(".png") {
                            Some("image/png")
                        } else if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
                            Some("image/jpeg")
                        } else if lower.ends_with(".gif") {
                            Some("image/gif")
                        } else if lower.ends_with(".webp") {
                            Some("image/webp")
                        } else if lower.ends_with(".bmp") {
                            Some("image/bmp")
                        } else if lower.ends_with(".svg") {
                            Some("image/svg+xml")
                        } else {
                            None
                        };
                        if let Some(mime_type) = mime {
                            if let Some(img_bytes) = read_zip_bytes(archive, img_path) {
                                let b64 = base64::engine::general_purpose::STANDARD.encode(&img_bytes);

                                // Extract Excel Picture Color / Recolor filters (<a:grayscl/>, <a:lum>, <a:biLevel>, <a:alphaModFix>)
                                let mut css_filters: Vec<String> = Vec::new();
                                if let Some(blip_sec) = extract_section(anchor, "a:blip") {
                                    if blip_sec.contains("<a:grayscl") {
                                        css_filters.push("grayscale(100%)".to_string());
                                    }
                                    if blip_sec.contains("<a:biLevel") {
                                        css_filters.push("grayscale(100%) contrast(300%)".to_string());
                                    }
                                    if let Some(lum) = iter_elements(blip_sec, "a:lum").first() {
                                        if let Some(b) = get_attr(lum, "bright").and_then(|s| s.parse::<f32>().ok()) {
                                            let pct = (100.0 + b / 1000.0).clamp(10.0, 250.0);
                                            css_filters.push(format!("brightness({:.0}%)", pct));
                                        }
                                        if let Some(c) = get_attr(lum, "contrast").and_then(|s| s.parse::<f32>().ok()) {
                                            let pct = (100.0 + c / 1000.0).clamp(10.0, 250.0);
                                            css_filters.push(format!("contrast({:.0}%)", pct));
                                        }
                                    }
                                    if let Some(alpha) = iter_elements(blip_sec, "a:alphaModFix").first() {
                                        if let Some(amt) = get_attr(alpha, "amt").and_then(|s| s.parse::<f32>().ok()) {
                                            let op = (amt / 100000.0).clamp(0.05, 1.0);
                                            css_filters.push(format!("opacity({:.2})", op));
                                        }
                                    }
                                }
                                let image_filter = if css_filters.is_empty() {
                                    None
                                } else {
                                    Some(css_filters.join(" "))
                                };

                                // Extract Picture Border (<xdr:spPr><a:ln>)
                                let image_border = extract_section(anchor, "xdr:spPr")
                                    .and_then(|sp_pr| extract_section(sp_pr, "a:ln"))
                                    .and_then(|ln_sec| {
                                        if ln_sec.contains("<a:noFill") {
                                            return None;
                                        }
                                        let color = extract_section(ln_sec, "a:solidFill")
                                            .and_then(|sf| extract_drawing_color(sf, theme_colors))?;
                                        let w_px = get_attr(ln_sec, "w")
                                            .and_then(|s| s.parse::<f32>().ok())
                                            .map(|w| (w / 9525.0).clamp(1.0, 6.0))
                                            .unwrap_or(1.0);
                                        Some(format!("{:.1}px solid {}", w_px, color))
                                    });

                                results.push(ExcelFloatingDrawing {
                                    kind: "image".to_string(),
                                    from_row: adj_from_r,
                                    from_col: adj_from_c,
                                    to_row: adj_to_r,
                                    to_col: adj_to_c,
                                    from_col_off_px,
                                    from_row_off_px,
                                    to_col_off_px,
                                    to_row_off_px,
                                    width_px,
                                    height_px,
                                    image_data_url: Some(format!("data:{};base64,{}", mime_type, b64)),
                                    image_filter,
                                    image_border,
                                    chart: None,
                                    shape: None,
                                });
                            }
                        }
                    }
                }
            }
            // 3. Grouped Shapes (<xdr:grpSp>)
            else if let Some(grp_sec) = extract_section(anchor, "xdr:grpSp") {
                if let Some(shape_info) = parse_group_shape(grp_sec, theme_colors) {
                    results.push(ExcelFloatingDrawing {
                        kind: "shape".to_string(),
                        from_row: adj_from_r,
                        from_col: adj_from_c,
                        to_row: adj_to_r,
                        to_col: adj_to_c,
                        from_col_off_px,
                        from_row_off_px,
                        to_col_off_px,
                        to_row_off_px,
                        width_px,
                        height_px,
                        image_data_url: None,
                        image_filter: None,
                        image_border: None,
                        chart: None,
                        shape: Some(shape_info),
                    });
                }
            }
            // 4. Single Shape / TextBox (<xdr:sp>)
            else if let Some(sp_sec) = extract_section(anchor, "xdr:sp") {
                if let Some(shape_info) = parse_shape_or_connector(sp_sec, false, theme_colors) {
                    results.push(ExcelFloatingDrawing {
                        kind: "shape".to_string(),
                        from_row: adj_from_r,
                        from_col: adj_from_c,
                        to_row: adj_to_r,
                        to_col: adj_to_c,
                        from_col_off_px,
                        from_row_off_px,
                        to_col_off_px,
                        to_row_off_px,
                        width_px,
                        height_px,
                        image_data_url: None,
                        image_filter: None,
                        image_border: None,
                        chart: None,
                        shape: Some(shape_info),
                    });
                }
            }
            // 5. Line / Connector (<xdr:cxnSp>)
            else if let Some(cxn_sec) = extract_section(anchor, "xdr:cxnSp") {
                if let Some(shape_info) = parse_shape_or_connector(cxn_sec, true, theme_colors) {
                    results.push(ExcelFloatingDrawing {
                        kind: "shape".to_string(),
                        from_row: adj_from_r,
                        from_col: adj_from_c,
                        to_row: adj_to_r,
                        to_col: adj_to_c,
                        from_col_off_px,
                        from_row_off_px,
                        to_col_off_px,
                        to_row_off_px,
                        width_px,
                        height_px,
                        image_data_url: None,
                        image_filter: None,
                        image_border: None,
                        chart: None,
                        shape: Some(shape_info),
                    });
                }
            }
        }
    }

    results
}

struct OoxmlStyleResult {
    styles: Vec<ExcelCellStyle>,
    num_fmts: Vec<Option<String>>,
    style_rows: Vec<Vec<u16>>,
    col_widths: Vec<Option<f32>>,
    row_heights: Vec<Option<f32>>,
    drawings: Vec<ExcelFloatingDrawing>,
    auto_filter: Option<ExcelAutoFilterRange>,
    eff_rows: usize,
    eff_cols: usize,
}

fn parse_cell_range_ref(ref_str: &str) -> Option<(usize, usize, usize, usize)> {
    let (a, b) = ref_str.split_once(':')?;
    let (r1, c1) = parse_cell_ref(a.trim())?;
    let (r2, c2) = parse_cell_ref(b.trim())?;
    Some((r1.min(r2), c1.min(c2), r1.max(r2), c1.max(c2)))
}

#[derive(Clone)]
struct CachedWorkbookThemeStyles {
    theme_colors: Vec<String>,
    styles: Vec<ExcelCellStyle>,
    num_fmts: Vec<Option<String>>,
}

static WORKBOOK_STYLE_CACHE: OnceLock<Mutex<HashMap<String, CachedWorkbookThemeStyles>>> =
    OnceLock::new();

fn workbook_cache_key(file_path: &Path) -> String {
    let meta = std::fs::metadata(file_path).ok();
    let len = meta.as_ref().map(|m| m.len()).unwrap_or(0);
    let mtime = meta
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format!("{}|{}|{}", file_path.to_string_lossy(), len, mtime)
}

fn load_or_cache_workbook_styles(
    file_path: &Path,
    archive: &mut ZipArchive<File>,
) -> Option<CachedWorkbookThemeStyles> {
    let key = workbook_cache_key(file_path);
    let cache = WORKBOOK_STYLE_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(guard) = cache.lock() {
        if let Some(hit) = guard.get(&key) {
            return Some(hit.clone());
        }
    }

    let theme_colors = read_zip_string(archive, "xl/theme/theme1.xml")
        .map(|xml| parse_theme_colors(&xml))
        .unwrap_or_else(default_theme_colors);

    let styles_xml = read_zip_string(archive, "xl/styles.xml")?;
    let (styles, num_fmts) = parse_styles_xml(&styles_xml, &theme_colors);
    if styles.is_empty() {
        return None;
    }

    let entry = CachedWorkbookThemeStyles {
        theme_colors,
        styles,
        num_fmts,
    };

    if let Ok(mut guard) = cache.lock() {
        if guard.len() >= 8 {
            guard.clear();
        }
        guard.insert(key, entry.clone());
    }
    Some(entry)
}

fn extract_xlsx_styles(
    file_path: &Path,
    sheet_name: &str,
    row_offset: usize,
    col_offset: usize,
    num_rows: usize,
    num_cols: usize,
) -> Option<OoxmlStyleResult> {
    let file = File::open(file_path).ok()?;
    let mut archive = ZipArchive::new(file).ok()?;

    let cached = load_or_cache_workbook_styles(file_path, &mut archive)?;
    let theme_colors = cached.theme_colors;
    let styles = cached.styles;
    let num_fmts = cached.num_fmts;

    let sheet_path = find_sheet_xml_path(&mut archive, sheet_name)?;
    let sheet_xml = read_zip_string(&mut archive, &sheet_path)?;

    // Extract floating drawings FIRST so object-only sheets still expand grid dimensions
    // and load exact Excel column widths, row heights, and background cell styles!
    let drawings = extract_sheet_drawings(&mut archive, &sheet_path, row_offset, col_offset, &theme_colors);

    let mut eff_rows = num_rows;
    let mut eff_cols = num_cols;
    if !drawings.is_empty() {
        for d in &drawings {
            eff_rows = eff_rows.max(d.to_row + 3);
            eff_cols = eff_cols.max(d.to_col + 2);
        }
        eff_rows = eff_rows.max(30);
        eff_cols = eff_cols.max(16);
    }
    // Cap expansion to reasonable preview bounds
    let eff_rows = eff_rows.min(num_rows.max(500));
    let eff_cols = eff_cols.min(num_cols.max(80));

    // AutoFilter range from <autoFilter ref="A1:H200"/>
    let auto_filter = iter_elements(&sheet_xml, "autoFilter")
        .first()
        .and_then(|el| get_attr(el, "ref"))
        .and_then(parse_cell_range_ref)
        .and_then(|(sr, sc, er, ec)| {
            if er < row_offset || ec < col_offset {
                return None;
            }
            let adj_sr = sr.saturating_sub(row_offset);
            let adj_sc = sc.saturating_sub(col_offset);
            let adj_er = er.saturating_sub(row_offset).min(eff_rows.saturating_sub(1));
            let adj_ec = ec.saturating_sub(col_offset).min(eff_cols.saturating_sub(1));
            if adj_sr < eff_rows && adj_sc < eff_cols {
                Some(ExcelAutoFilterRange {
                    start_row: adj_sr,
                    start_col: adj_sc,
                    end_row: adj_er.max(adj_sr),
                    end_col: adj_ec.max(adj_sc),
                })
            } else {
                None
            }
        });

    // Column widths from <cols><col min="" max="" width=""/></cols>
    let mut col_widths: Vec<Option<f32>> = vec![None; eff_cols];
    if let Some(cols_sec) = extract_section(&sheet_xml, "cols") {
        for col_el in iter_elements(cols_sec, "col") {
            let min_c = get_attr(col_el, "min").and_then(|s| s.parse::<usize>().ok()).unwrap_or(1);
            let max_c = get_attr(col_el, "max").and_then(|s| s.parse::<usize>().ok()).unwrap_or(min_c);
            if let Some(w) = get_attr(col_el, "width").and_then(|s| s.parse::<f32>().ok()) {
                // Convert Excel character width to approximate px (preserve narrow spacer columns)
                let px = (w * 7.5 + 5.0).clamp(6.0, 480.0);
                let start = min_c.saturating_sub(1);
                let end = max_c.saturating_sub(1).min(col_offset + eff_cols);
                for c in start..=end {
                    if c >= col_offset {
                        let adj_c = c - col_offset;
                        if adj_c < eff_cols {
                            col_widths[adj_c] = Some(px);
                        }
                    }
                }
            }
        }
    }

    let mut style_rows: Vec<Vec<u16>> = vec![vec![0u16; eff_cols]; eff_rows];
    let mut row_heights: Vec<Option<f32>> = vec![None; eff_rows];

    // Fast linear scan over <sheetData> for <row ...> and <c r="..." s="...">
    if let Some(sheet_data_sec) = extract_section(&sheet_xml, "sheetData") {
        let bytes = sheet_data_sec.as_bytes();
        let len = bytes.len();
        let mut pos = 0usize;
        let mut row_default_style: HashMap<usize, u16> = HashMap::new();

        while pos < len {
            let Some(lt_rel) = bytes[pos..].iter().position(|&b| b == b'<') else { break };
            let start = pos + lt_rel;
            let Some(gt_rel) = bytes[start..].iter().position(|&b| b == b'>') else { break };
            let end = start + gt_rel + 1;
            let tag = &sheet_data_sec[start..end];
            pos = end;

            if tag.starts_with("<row ") || tag.starts_with("<row>") {
                if let Some(r_idx) = get_attr(tag, "r").and_then(|s| s.parse::<usize>().ok()) {
                    let r0 = r_idx.saturating_sub(1);
                    if r0 >= row_offset && r0 - row_offset < eff_rows {
                        let adj_r = r0 - row_offset;
                        if let Some(ht) = get_attr(tag, "ht").and_then(|s| s.parse::<f32>().ok()) {
                            row_heights[adj_r] = Some((ht * 1.333).clamp(4.0, 320.0));
                        }
                        if get_attr(tag, "customFormat") == Some("1") {
                            if let Some(s_idx) = get_attr(tag, "s").and_then(|s| s.parse::<u16>().ok()) {
                                row_default_style.insert(adj_r, s_idx);
                            }
                        }
                    }
                }
            } else if tag.starts_with("<c ") {
                if let Some(s_str) = get_attr(tag, "s") {
                    if let Ok(s_idx) = s_str.parse::<u16>() {
                        if (s_idx as usize) < styles.len() {
                            if let Some(r_str) = get_attr(tag, "r") {
                                if let Some((r0, c0)) = parse_cell_ref(r_str) {
                                    if r0 >= row_offset && c0 >= col_offset {
                                        let adj_r = r0 - row_offset;
                                        let adj_c = c0 - col_offset;
                                        if adj_r < eff_rows && adj_c < eff_cols {
                                            style_rows[adj_r][adj_c] = s_idx;
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        // Apply row-level customFormat style to cells with style 0
        for (adj_r, s_idx) in row_default_style {
            if (s_idx as usize) < styles.len() {
                for cell_s in &mut style_rows[adj_r] {
                    if *cell_s == 0 {
                        *cell_s = s_idx;
                    }
                }
            }
        }
    }

    Some(OoxmlStyleResult {
        styles,
        num_fmts,
        style_rows,
        col_widths,
        row_heights,
        drawings,
        auto_filter,
        eff_rows,
        eff_cols,
    })
}

fn cell_to_string(cell: &Data) -> String {
    match cell {
        Data::String(s) => s.clone(),
        Data::Float(f) => {
            if f.fract() == 0.0 && *f >= (i64::MIN as f64) && *f <= (i64::MAX as f64) {
                (*f as i64).to_string()
            } else {
                let rounded = (f * 1e10).round() / 1e10;
                rounded.to_string()
            }
        }
        Data::Int(i) => i.to_string(),
        Data::Bool(b) => if *b { "TRUE".to_string() } else { "FALSE".to_string() },
        Data::DateTime(d) => {
            if let Some(dt) = d.as_datetime() {
                let s = dt.to_string();
                if let Some(date_only) = s.strip_suffix(" 00:00:00") {
                    date_only.to_string()
                } else {
                    s
                }
            } else {
                d.to_string()
            }
        }
        Data::DateTimeIso(s) => s.clone(),
        Data::DurationIso(s) => s.clone(),
        Data::Error(e) => format!("{:?}", e),
        Data::Empty => String::new(),
    }
}

fn parse_delimited_text(content: &str, delimiter: char, max_rows: usize) -> (Vec<Vec<String>>, usize, usize, bool) {
    let mut rows: Vec<Vec<String>> = Vec::new();
    let mut current_row: Vec<String> = Vec::new();
    let mut current_field = String::new();
    let mut in_quotes = false;
    let mut chars = content.chars().peekable();
    let mut max_cols = 0usize;
    let mut total_rows = 0usize;

    while let Some(ch) = chars.next() {
        if in_quotes {
            if ch == '"' {
                if chars.peek() == Some(&'"') {
                    chars.next();
                    current_field.push('"');
                } else {
                    in_quotes = false;
                }
            } else {
                current_field.push(ch);
            }
        } else if ch == '"' && current_field.is_empty() {
            in_quotes = true;
        } else if ch == delimiter {
            current_row.push(std::mem::take(&mut current_field));
        } else if ch == '\r' || ch == '\n' {
            if ch == '\r' && chars.peek() == Some(&'\n') {
                chars.next();
            }
            current_row.push(std::mem::take(&mut current_field));
            total_rows += 1;
            if current_row.len() > max_cols {
                max_cols = current_row.len();
            }
            if rows.len() < max_rows {
                rows.push(std::mem::take(&mut current_row));
            } else {
                current_row.clear();
            }
        } else {
            current_field.push(ch);
        }
    }

    if !current_field.is_empty() || !current_row.is_empty() {
        current_row.push(current_field);
        total_rows += 1;
        if current_row.len() > max_cols {
            max_cols = current_row.len();
        }
        if rows.len() < max_rows {
            rows.push(current_row);
        }
    }

    for r in &mut rows {
        if r.len() < max_cols {
            r.resize(max_cols, String::new());
        }
    }

    let truncated = total_rows > max_rows;
    (rows, total_rows, max_cols, truncated)
}

#[tauri::command]
pub async fn get_excel_sheet_data(
    file_path: String,
    sheet_name: Option<String>,
    max_rows: Option<usize>,
) -> Result<ExcelSheetData, String> {
    let row_limit = max_rows.unwrap_or(20_000).clamp(100, 100_000);
    tauri::async_runtime::spawn_blocking(move || {
        let p = Path::new(&file_path);
        if !p.exists() {
            return Err(format!("File not found: {}", file_path));
        }

        let ext = p
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();

        if ext == "csv" || ext == "tsv" {
            let bytes = std::fs::read(p).map_err(|e| format!("Failed to read file: {}", e))?;
            let (decoded, _, _) = encoding_rs::UTF_8.decode(&bytes);
            let content = decoded.trim_start_matches('\u{feff}');
            let delimiter = if ext == "tsv" { '\t' } else { ',' };
            let (rows, total_rows, total_cols, truncated) =
                parse_delimited_text(content, delimiter, row_limit);
            let sheet = p
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("Sheet1")
                .to_string();
            return Ok(ExcelSheetData {
                sheet_names: vec![sheet.clone()],
                selected_sheet: sheet,
                total_rows,
                total_cols,
                row_offset: 0,
                col_offset: 0,
                rows,
                merges: Vec::new(),
                truncated,
                styles: Vec::new(),
                style_rows: Vec::new(),
                col_widths: Vec::new(),
                row_heights: Vec::new(),
                has_styles: false,
                drawings: Vec::new(),
                auto_filter: None,
                raw_cell_values: HashMap::new(),
                formulas: HashMap::new(),
            });
        }

        // Warm workbook styles/theme cache in parallel with calamine::open_workbook_auto for .xlsx/.xlsm
        let is_ooxml = ext == "xlsx" || ext == "xlsm";
        let mut workbook = std::thread::scope(|scope| {
            if is_ooxml {
                scope.spawn(|| {
                    if let Ok(f) = File::open(p) {
                        if let Ok(mut arc) = ZipArchive::new(f) {
                            let _ = load_or_cache_workbook_styles(p, &mut arc);
                        }
                    }
                });
            }
            open_workbook_auto(p)
        })
        .map_err(|e| format!("Failed to open Excel workbook: {}", e))?;

        let sheet_names = workbook.sheet_names().to_vec();
        if sheet_names.is_empty() {
            return Err("Workbook does not contain any sheets.".to_string());
        }

        let selected_sheet = sheet_name
            .filter(|name| sheet_names.contains(name))
            .unwrap_or_else(|| sheet_names[0].clone());

        let mut raw_merges: Vec<(u32, u32, u32, u32)> = Vec::new();
        match &mut workbook {
            Sheets::Xlsx(xlsx) => {
                if let Ok(m_list) = xlsx.merge_cells_by_sheet_name(&selected_sheet) {
                    for m in m_list {
                        raw_merges.push((m.start.0, m.start.1, m.end.0, m.end.1));
                    }
                }
            }
            Sheets::Xls(xls) => {
                if let Ok(m_list) = xls.merge_cells_by_sheet_name(&selected_sheet) {
                    for m in m_list {
                        raw_merges.push((m.start.0, m.start.1, m.end.0, m.end.1));
                    }
                }
            }
            _ => {}
        }

        let range = workbook
            .worksheet_range(&selected_sheet)
            .map_err(|e| format!("Failed to read sheet '{}': {}", selected_sheet, e))?;

        let (start_r, start_c) = range.start().map(|(r, c)| (r as usize, c as usize)).unwrap_or((0, 0));
        let (range_rows, range_cols) = range.get_size();

        let pad_rows = if start_r <= 50 { start_r } else { 0 };
        let pad_cols = if start_c <= 50 { start_c } else { 0 };
        let row_offset = start_r - pad_rows;
        let col_offset = start_c - pad_cols;

        // 수식(Formula) 추출 (xlsx, xlsm, xls, ods 공유 수식 포함)
        let mut formulas: HashMap<String, String> = HashMap::new();
        if let Ok(formula_range) = workbook.worksheet_formula(&selected_sheet) {
            let (f_start_r, f_start_c) = formula_range
                .start()
                .map(|(r, c)| (r as usize, c as usize))
                .unwrap_or((0, 0));
            for (rel_r, rel_c, f_str) in formula_range.used_cells() {
                let trimmed = f_str.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let abs_r = f_start_r + rel_r;
                let abs_c = f_start_c + rel_c;
                if abs_r < row_offset || abs_c < col_offset {
                    continue;
                }
                let adj_r = abs_r - row_offset;
                let adj_c = abs_c - col_offset;
                if adj_r >= row_limit {
                    continue;
                }
                let normalized = if trimmed.starts_with('=') {
                    trimmed.to_string()
                } else {
                    format!("={}", trimmed)
                };
                formulas.insert(format!("{},{}", adj_r, adj_c), normalized);
            }
        }

        let mut total_rows = pad_rows + range_rows;
        let mut total_cols = pad_cols + range_cols;
        let truncated = total_rows > row_limit;
        let max_output_rows = total_rows.min(row_limit);

        let mut rows: Vec<Vec<String>> = Vec::with_capacity(max_output_rows);
        let mut raw_nums: Vec<Vec<Option<f64>>> = Vec::with_capacity(max_output_rows);
        for _ in 0..pad_rows.min(max_output_rows) {
            rows.push(vec![String::new(); total_cols]);
            raw_nums.push(vec![None; total_cols]);
        }

        let remaining_rows = max_output_rows.saturating_sub(rows.len());
        for row in range.rows().take(remaining_rows) {
            let mut r = Vec::with_capacity(total_cols);
            let mut rn = Vec::with_capacity(total_cols);
            for _ in 0..pad_cols {
                r.push(String::new());
                rn.push(None);
            }
            for cell in row {
                let num_val = match cell {
                    Data::Float(f) => Some(*f),
                    Data::Int(i) => Some(*i as f64),
                    _ => None,
                };
                rn.push(num_val);
                r.push(cell_to_string(cell));
            }
            rows.push(r);
            raw_nums.push(rn);
        }

        let mut merges: Vec<ExcelMergeRange> = Vec::new();
        for (sr, sc, er, ec) in raw_merges {
            let sr = sr as usize;
            let sc = sc as usize;
            let er = er as usize;
            let ec = ec as usize;
            if sr < row_offset || sc < col_offset {
                continue;
            }
            let adj_r = sr - row_offset;
            let adj_c = sc - col_offset;
            if adj_r >= max_output_rows || adj_c >= total_cols {
                continue;
            }
            let adj_er = er.saturating_sub(row_offset).min(max_output_rows.saturating_sub(1));
            let adj_ec = ec.saturating_sub(col_offset).min(total_cols.saturating_sub(1));
            let rowspan = adj_er.saturating_sub(adj_r) + 1;
            let colspan = adj_ec.saturating_sub(adj_c) + 1;
            if rowspan > 1 || colspan > 1 {
                merges.push(ExcelMergeRange {
                    row: adj_r,
                    col: adj_c,
                    rowspan,
                    colspan,
                });
            }
        }

        // .xlsx / .xlsm OOXML 스타일(폰트/색상/배경색/테두리/정렬/열너비/행높이/단위/오토필터) 추출
        let ooxml_styles = if ext == "xlsx" || ext == "xlsm" {
            extract_xlsx_styles(p, &selected_sheet, row_offset, col_offset, rows.len(), total_cols)
        } else {
            None
        };

        let mut raw_cell_values: HashMap<String, String> = HashMap::new();
        let (styles, style_rows, col_widths, row_heights, has_styles, drawings, auto_filter) = match ooxml_styles {
            Some(s) => {
                // Object-only 시트 등 drawings 영역이 셀 범위보다 넓으면 rows도 함께 확장
                if s.eff_cols > total_cols {
                    total_cols = s.eff_cols;
                    for r in &mut rows {
                        r.resize(total_cols, String::new());
                    }
                    for rn in &mut raw_nums {
                        rn.resize(total_cols, None);
                    }
                }
                if s.eff_rows > rows.len() {
                    total_rows = total_rows.max(s.eff_rows);
                    while rows.len() < s.eff_rows {
                        rows.push(vec![String::new(); total_cols]);
                        raw_nums.push(vec![None; total_cols]);
                    }
                }

                // 숫자 셀에 Excel 표시 형식(단위: 원, %, kg, 통화 기호, 천단위 콤마 등) 적용하고 원본 값은 별도 보관
                if !s.num_fmts.is_empty() && s.style_rows.len() == rows.len() {
                    for (r_idx, row_vals) in rows.iter_mut().enumerate() {
                        let s_row = &s.style_rows[r_idx];
                        let n_row = &raw_nums[r_idx];
                        for (c_idx, cell_str) in row_vals.iter_mut().enumerate() {
                            if let Some(num_v) = n_row.get(c_idx).and_then(|v| *v) {
                                let s_idx = s_row.get(c_idx).copied().unwrap_or(0) as usize;
                                if let Some(Some(fmt_code)) = s.num_fmts.get(s_idx) {
                                    if let Some(formatted) = format_excel_number(num_v, fmt_code) {
                                        if formatted != *cell_str {
                                            raw_cell_values.insert(
                                                format!("{},{}", r_idx, c_idx),
                                                cell_str.clone(),
                                            );
                                            *cell_str = formatted;
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                (s.styles, s.style_rows, s.col_widths, s.row_heights, true, s.drawings, s.auto_filter)
            }
            None => (Vec::new(), Vec::new(), Vec::new(), Vec::new(), false, Vec::new(), None),
        };

        Ok(ExcelSheetData {
            sheet_names,
            selected_sheet,
            total_rows,
            total_cols,
            row_offset,
            col_offset,
            rows,
            merges,
            truncated,
            styles,
            style_rows,
            col_widths,
            row_heights,
            has_styles,
            drawings,
            auto_filter,
            raw_cell_values,
            formulas,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}


// ============================================================================
// Streaming Excel Session Engine (v2):
// 1. Streaming OOXML style/height/formula-presence scan (zero full-XML String)
// 2. Full-sheet Rust storage + viewport-only IPC (no 20,000-row truncation)
// 3. Persistent workbook & per-sheet session cache (0ms sheet switches)
// 4. Rust-side full-sheet search & Excel-style sorting across 100k+ rows
// ============================================================================

const STREAMING_ROW_THRESHOLD: usize = 5_000;
const MAX_EXCEL_SESSIONS: usize = 6;
static EXCEL_SESSION_COUNTER: AtomicU64 = AtomicU64::new(1);

struct StreamingStyleResult {
    styles: Vec<ExcelCellStyle>,
    num_fmts: Vec<Option<String>>,
    /// Sparse style rows: only rows that contain at least one non-zero style index
    style_rows: HashMap<usize, Vec<u16>>,
    col_widths: Vec<Option<f32>>,
    /// Sparse custom row heights (in px)
    row_heights: HashMap<usize, f32>,
    drawings: Vec<ExcelFloatingDrawing>,
    auto_filter: Option<ExcelAutoFilterRange>,
    eff_rows: usize,
    eff_cols: usize,
    has_formulas: bool,
}

/// Stream-scan a single XML tag `<...>` from a `BufRead` without loading the entire XML file.
fn read_next_xml_tag<R: BufRead>(reader: &mut R, out: &mut Vec<u8>) -> std::io::Result<bool> {
    out.clear();
    // Skip until '<'
    loop {
        let buf = reader.fill_buf()?;
        if buf.is_empty() {
            return Ok(false);
        }
        if let Some(pos) = memchr::memchr(b'<', buf) {
            reader.consume(pos);
            break;
        } else {
            let len = buf.len();
            reader.consume(len);
        }
    }
    // Read until '>' (cap single tag at 64KB for safety)
    loop {
        let buf = reader.fill_buf()?;
        if buf.is_empty() {
            return Ok(!out.is_empty());
        }
        if let Some(pos) = memchr::memchr(b'>', buf) {
            let take = pos + 1;
            if out.len() + take <= 65_536 {
                out.extend_from_slice(&buf[..take]);
            }
            reader.consume(take);
            return Ok(true);
        } else {
            let len = buf.len();
            if out.len() + len <= 65_536 {
                out.extend_from_slice(buf);
            }
            reader.consume(len);
        }
    }
}

/// Streaming OOXML style / column-width / row-height / autoFilter / formula-presence extractor.
/// Uses ~256 KB of buffer RAM even on 400 MB uncompressed sheet XMLs.
fn extract_xlsx_styles_streaming(
    file_path: &Path,
    sheet_name: &str,
    row_offset: usize,
    col_offset: usize,
    num_rows: usize,
    num_cols: usize,
) -> Option<StreamingStyleResult> {
    let file = File::open(file_path).ok()?;
    let mut archive = ZipArchive::new(file).ok()?;

    let cached = load_or_cache_workbook_styles(file_path, &mut archive)?;
    let theme_colors = cached.theme_colors;
    let styles = cached.styles;
    let num_fmts = cached.num_fmts;

    let sheet_path = find_sheet_xml_path(&mut archive, sheet_name)?;
    let drawings =
        extract_sheet_drawings(&mut archive, &sheet_path, row_offset, col_offset, &theme_colors);

    let mut eff_rows = num_rows;
    let mut eff_cols = num_cols;
    if !drawings.is_empty() {
        for d in &drawings {
            eff_rows = eff_rows.max(d.to_row + 3);
            eff_cols = eff_cols.max(d.to_col + 2);
        }
        eff_rows = eff_rows.max(30);
        eff_cols = eff_cols.max(16);
    }
    // For drawing-only expansion, cap at reasonable bounds while never shrinking real data rows
    let eff_rows = eff_rows.max(num_rows);
    let eff_cols = eff_cols.max(num_cols);

    let mut col_widths: Vec<Option<f32>> = vec![None; eff_cols];
    let mut style_rows: HashMap<usize, Vec<u16>> = HashMap::new();
    let mut row_heights: HashMap<usize, f32> = HashMap::new();
    let mut auto_filter: Option<ExcelAutoFilterRange> = None;
    let mut has_formulas = false;

    let entry = archive.by_name(&sheet_path).ok()?;
    let mut reader = BufReader::with_capacity(256 * 1024, entry);
    let mut tag_buf = Vec::with_capacity(512);
    let mut in_cols = false;
    let mut in_sheet_data = false;
    let mut current_row_adj: Option<usize> = None;
    let mut current_row_default_style: u16 = 0;

    while let Ok(true) = read_next_xml_tag(&mut reader, &mut tag_buf) {
        let Ok(tag) = std::str::from_utf8(&tag_buf) else {
            continue;
        };

        if in_sheet_data {
            if tag.starts_with("<c ") {
                if let Some(s_str) = get_attr(tag, "s") {
                    if let Ok(s_idx) = s_str.parse::<u16>() {
                        if s_idx != 0 && (s_idx as usize) < styles.len() {
                            if let Some(r_str) = get_attr(tag, "r") {
                                if let Some((r0, c0)) = parse_cell_ref(r_str) {
                                    if r0 >= row_offset && c0 >= col_offset {
                                        let adj_r = r0 - row_offset;
                                        let adj_c = c0 - col_offset;
                                        if adj_r < eff_rows && adj_c < eff_cols {
                                            let row_vec = style_rows
                                                .entry(adj_r)
                                                .or_insert_with(|| vec![0u16; eff_cols]);
                                            row_vec[adj_c] = s_idx;
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            } else if tag.starts_with("<f>") || tag.starts_with("<f ") {
                has_formulas = true;
            } else if tag.starts_with("<row ") || tag.starts_with("<row>") {
                // Finalize previous row's customFormat default style if any
                if let Some(prev_r) = current_row_adj.take() {
                    if current_row_default_style != 0 {
                        let row_vec = style_rows
                            .entry(prev_r)
                            .or_insert_with(|| vec![0u16; eff_cols]);
                        for s in row_vec.iter_mut() {
                            if *s == 0 {
                                *s = current_row_default_style;
                            }
                        }
                    }
                }
                current_row_default_style = 0;

                if let Some(r_idx) = get_attr(tag, "r").and_then(|s| s.parse::<usize>().ok()) {
                    let r0 = r_idx.saturating_sub(1);
                    if r0 >= row_offset && r0 - row_offset < eff_rows {
                        let adj_r = r0 - row_offset;
                        current_row_adj = Some(adj_r);
                        if let Some(ht) = get_attr(tag, "ht").and_then(|s| s.parse::<f32>().ok()) {
                            row_heights.insert(adj_r, (ht * 1.333).clamp(4.0, 320.0));
                        }
                        if get_attr(tag, "customFormat") == Some("1") {
                            if let Some(s_idx) =
                                get_attr(tag, "s").and_then(|s| s.parse::<u16>().ok())
                            {
                                if (s_idx as usize) < styles.len() {
                                    current_row_default_style = s_idx;
                                }
                            }
                        }
                    }
                }
            } else if tag.starts_with("</sheetData") {
                if let Some(prev_r) = current_row_adj.take() {
                    if current_row_default_style != 0 {
                        let row_vec = style_rows
                            .entry(prev_r)
                            .or_insert_with(|| vec![0u16; eff_cols]);
                        for s in row_vec.iter_mut() {
                            if *s == 0 {
                                *s = current_row_default_style;
                            }
                        }
                    }
                }
                in_sheet_data = false;
            }
        } else if in_cols {
            if tag.starts_with("<col ") {
                let min_c = get_attr(tag, "min")
                    .and_then(|s| s.parse::<usize>().ok())
                    .unwrap_or(1);
                let max_c = get_attr(tag, "max")
                    .and_then(|s| s.parse::<usize>().ok())
                    .unwrap_or(min_c);
                if let Some(w) = get_attr(tag, "width").and_then(|s| s.parse::<f32>().ok()) {
                    let px = (w * 7.5 + 5.0).clamp(6.0, 480.0);
                    let start = min_c.saturating_sub(1);
                    let end = max_c.saturating_sub(1).min(col_offset + eff_cols);
                    for c in start..=end {
                        if c >= col_offset {
                            let adj_c = c - col_offset;
                            if adj_c < eff_cols {
                                col_widths[adj_c] = Some(px);
                            }
                        }
                    }
                }
            } else if tag.starts_with("</cols") {
                in_cols = false;
            }
        } else if tag.starts_with("<sheetData>") || tag.starts_with("<sheetData ") {
            in_sheet_data = true;
        } else if tag.starts_with("<cols>") || tag.starts_with("<cols ") {
            in_cols = true;
        } else if tag.starts_with("<autoFilter ") && auto_filter.is_none() {
            auto_filter = get_attr(tag, "ref")
                .and_then(parse_cell_range_ref)
                .and_then(|(sr, sc, er, ec)| {
                    if er < row_offset || ec < col_offset {
                        return None;
                    }
                    let adj_sr = sr.saturating_sub(row_offset);
                    let adj_sc = sc.saturating_sub(col_offset);
                    let adj_er = er.saturating_sub(row_offset).min(eff_rows.saturating_sub(1));
                    let adj_ec = ec.saturating_sub(col_offset).min(eff_cols.saturating_sub(1));
                    if adj_sr < eff_rows && adj_sc < eff_cols {
                        Some(ExcelAutoFilterRange {
                            start_row: adj_sr,
                            start_col: adj_sc,
                            end_row: adj_er.max(adj_sr),
                            end_col: adj_ec.max(adj_sc),
                        })
                    } else {
                        None
                    }
                });
        }
    }

    Some(StreamingStyleResult {
        styles,
        num_fmts,
        style_rows,
        col_widths,
        row_heights,
        drawings,
        auto_filter,
        eff_rows,
        eff_cols,
        has_formulas,
    })
}

struct CachedSheet {
    total_rows: usize,
    total_cols: usize,
    row_offset: usize,
    col_offset: usize,
    rows: Vec<Vec<String>>,
    merges: Vec<ExcelMergeRange>,
    styles: Vec<ExcelCellStyle>,
    style_rows: HashMap<usize, Vec<u16>>,
    col_widths: Vec<Option<f32>>,
    row_heights: HashMap<usize, f32>,
    has_styles: bool,
    drawings: Vec<ExcelFloatingDrawing>,
    auto_filter: Option<ExcelAutoFilterRange>,
    raw_cell_values: HashMap<String, String>,
    formulas: HashMap<String, String>,
    /// Optional row permutation when sorted in Rust
    row_order: Option<Vec<usize>>,
    /// True while background streaming thread is still appending remaining rows
    is_loading_more: bool,
}

struct ExcelWorkbookSession {
    file_path: String,
    cache_key: String,
    ext: String,
    sheet_names: Vec<String>,
    /// For .xlsx/.xlsm: sheet name -> zip path (e.g. "xl/worksheets/sheet1.xml")
    sheet_paths: HashMap<String, String>,
    /// For .xlsx/.xlsm: cached shared strings parsed once per workbook
    shared_strings: Arc<Vec<String>>,
    /// For .xlsx/.xlsm: cached theme + styles + num_fmts
    theme_styles: Option<CachedWorkbookThemeStyles>,
    /// Keep opened calamine workbook alive for legacy formats (.xls/.xlsb/.ods)
    workbook: Option<Sheets<BufReader<File>>>,
    sheets: HashMap<String, Arc<Mutex<CachedSheet>>>,
    /// Shared cancellation flag to stop background loaders immediately on close/reload
    cancelled: Arc<AtomicBool>,
    prewarm_started: bool,
}

static EXCEL_SESSIONS: OnceLock<DashMap<String, Arc<Mutex<ExcelWorkbookSession>>>> =
    OnceLock::new();

fn excel_sessions() -> &'static DashMap<String, Arc<Mutex<ExcelWorkbookSession>>> {
    EXCEL_SESSIONS.get_or_init(DashMap::new)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExcelSheetMetaResponse {
    pub session_id: String,
    pub sheet_names: Vec<String>,
    pub selected_sheet: String,
    pub total_rows: usize,
    pub total_cols: usize,
    pub row_offset: usize,
    pub col_offset: usize,
    pub truncated: bool,
    pub streaming_mode: bool,
    pub is_loading_more: bool,
    pub open_ms: u64,
    pub merges: Vec<ExcelMergeRange>,
    pub styles: Vec<ExcelCellStyle>,
    pub col_widths: Vec<Option<f32>>,
    pub row_heights_sparse: HashMap<usize, f32>,
    pub has_styles: bool,
    pub drawings: Vec<ExcelFloatingDrawing>,
    pub auto_filter: Option<ExcelAutoFilterRange>,
    pub sample_rows: Vec<Vec<String>>,
    /// Populated only when !streaming_mode (small sheets <= 5,000 rows) for 1-roundtrip load
    #[serde(skip_serializing_if = "Option::is_none")]
    pub initial_rows: Option<Vec<Vec<String>>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub initial_style_rows: Option<Vec<Vec<u16>>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub initial_raw_cell_values: Option<HashMap<String, String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub initial_formulas: Option<HashMap<String, String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExcelSheetRowsPage {
    pub start_row: usize,
    pub total_rows: usize,
    pub rows: Vec<Vec<String>>,
    pub style_rows: HashMap<usize, Vec<u16>>,
    pub raw_cell_values: HashMap<String, String>,
    pub formulas: HashMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExcelSearchHit {
    pub row: usize,
    pub col: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExcelSearchResult {
    pub hits: Vec<ExcelSearchHit>,
    pub total_found: usize,
    pub truncated: bool,
    pub elapsed_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExcelSortResult {
    pub total_rows: usize,
    pub elapsed_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExcelLoadStatusResponse {
    pub total_rows: usize,
    pub total_cols: usize,
    pub is_loading_more: bool,
    pub merges: Vec<ExcelMergeRange>,
    pub auto_filter: Option<ExcelAutoFilterRange>,
}

/// Extract ordered sheet names and their ZIP XML paths from `xl/workbook.xml` + `xl/_rels/workbook.xml.rels`.
fn parse_xlsx_sheet_list(archive: &mut ZipArchive<File>) -> Option<(Vec<String>, HashMap<String, String>)> {
    let wb_xml = read_zip_string(archive, "xl/workbook.xml")?;
    let rels_xml = read_zip_string(archive, "xl/_rels/workbook.xml.rels")?;

    let mut rid_to_target: HashMap<String, String> = HashMap::new();
    for rel_el in iter_elements(&rels_xml, "Relationship") {
        if let (Some(id), Some(target)) = (get_attr(rel_el, "Id"), get_attr(rel_el, "Target")) {
            let clean = target.trim_start_matches('/');
            let full = if clean.starts_with("xl/") {
                clean.to_string()
            } else {
                format!("xl/{}", clean.trim_start_matches("../"))
            };
            rid_to_target.insert(id.to_string(), full);
        }
    }

    let mut names = Vec::new();
    let mut paths = HashMap::new();
    for sheet_el in iter_elements(&wb_xml, "sheet") {
        if let Some(name_raw) = get_attr(sheet_el, "name") {
            let name = crate::excel_fast_xlsx::unescape_xml(name_raw);
            let rid = get_attr(sheet_el, "r:id").or_else(|| get_attr(sheet_el, "id"));
            if let Some(rid_val) = rid {
                if let Some(target_path) = rid_to_target.get(rid_val) {
                    names.push(name.clone());
                    paths.insert(name, target_path.clone());
                }
            }
        }
    }
    if names.is_empty() {
        return None;
    }
    Some((names, paths))
}

/// Start single-pass progressive streaming load for an `.xlsx`/`.xlsm` sheet.
/// Returns as soon as the first 1,500 rows (or EOF) are loaded (~30–100ms), while continuing
/// to stream the remaining rows in the background without reopening the ZIP.
fn start_fast_xlsx_sheet_load(
    file_path: String,
    sheet_path: String,
    shared_strings: Arc<Vec<String>>,
    theme_styles: Option<CachedWorkbookThemeStyles>,
    cancelled: Arc<AtomicBool>,
    wait_for_first_batch: bool,
    on_complete_prewarm: Option<Box<dyn FnOnce() + Send + 'static>>,
) -> Arc<Mutex<CachedSheet>> {
    let styles_vec = theme_styles
        .as_ref()
        .map(|ts| ts.styles.clone())
        .unwrap_or_default();
    let has_styles = !styles_vec.is_empty();

    let sheet_arc = Arc::new(Mutex::new(CachedSheet {
        total_rows: 0,
        total_cols: 1,
        row_offset: 0,
        col_offset: 0,
        rows: Vec::new(),
        merges: Vec::new(),
        styles: styles_vec,
        style_rows: HashMap::new(),
        col_widths: Vec::new(),
        row_heights: HashMap::new(),
        has_styles,
        drawings: Vec::new(),
        auto_filter: None,
        raw_cell_values: HashMap::new(),
        formulas: HashMap::new(),
        row_order: None,
        is_loading_more: true,
    }));

    let ready_signal = Arc::new((Mutex::new(false), Condvar::new()));
    let worker_sheet = Arc::clone(&sheet_arc);
    let worker_signal = Arc::clone(&ready_signal);

    std::thread::spawn(move || {
        let notify_ready = |sig: &Arc<(Mutex<bool>, Condvar)>| {
            if let Ok(mut done) = sig.0.lock() {
                if !*done {
                    *done = true;
                    sig.1.notify_all();
                }
            }
        };

        let result = (|| -> Option<()> {
            let f = File::open(&file_path).ok()?;
            let mut archive = ZipArchive::new(f).ok()?;

            let theme_colors = theme_styles
                .as_ref()
                .map(|ts| ts.theme_colors.clone())
                .unwrap_or_else(default_theme_colors);
            let num_fmts = theme_styles
                .as_ref()
                .map(|ts| ts.num_fmts.clone())
                .unwrap_or_default();
            let styles_len = theme_styles
                .as_ref()
                .map(|ts| ts.styles.len())
                .unwrap_or(0);

            // Extract drawings (fast: only reads small drawing XMLs if sheet rels exist)
            let drawings =
                extract_sheet_drawings(&mut archive, &sheet_path, 0, 0, &theme_colors);
            if !drawings.is_empty() {
                if let Ok(mut sh) = worker_sheet.lock() {
                    sh.drawings = drawings;
                }
            }

            let entry = archive.by_name(&sheet_path).ok()?;

            stream_parse_xlsx_sheet(
                entry,
                &shared_strings,
                styles_len,
                &num_fmts,
                format_excel_number,
                1_500, // First screen ready after 1,500 rows (~30-80ms!)
                8_000, // Subsequent background chunks
                &cancelled,
                |header| {
                    if let Ok(mut sh) = worker_sheet.lock() {
                        if !header.col_widths.is_empty() {
                            sh.col_widths = header.col_widths;
                        }
                        if header.dimension_cols > sh.total_cols {
                            sh.total_cols = header.dimension_cols;
                        }
                    }
                },
                |mut batch, is_first| {
                    if let Ok(mut sh) = worker_sheet.lock() {
                        if batch.max_cols > sh.total_cols {
                            sh.total_cols = batch.max_cols;
                        }
                        sh.rows.append(&mut batch.rows);
                        sh.total_rows = sh.rows.len();
                        for (r, sr) in batch.style_rows {
                            sh.style_rows.insert(r, sr);
                        }
                        for (r, h) in batch.row_heights {
                            sh.row_heights.insert(r, h);
                        }
                        for (k, v) in batch.formulas {
                            sh.formulas.insert(k, v);
                        }
                        for (k, v) in batch.raw_cell_values {
                            sh.raw_cell_values.insert(k, v);
                        }
                    }
                    if is_first {
                        notify_ready(&worker_signal);
                    }
                },
                |footer| {
                    if let Ok(mut sh) = worker_sheet.lock() {
                        let total_r = sh.rows.len();
                        let total_c = sh.total_cols;
                        for (sr, sc, er, ec) in footer.merges {
                            if sr < total_r && sc < total_c {
                                let rowspan = er.min(total_r.saturating_sub(1)).saturating_sub(sr) + 1;
                                let colspan = ec.min(total_c.saturating_sub(1)).saturating_sub(sc) + 1;
                                if rowspan > 1 || colspan > 1 {
                                    sh.merges.push(ExcelMergeRange {
                                        row: sr,
                                        col: sc,
                                        rowspan,
                                        colspan,
                                    });
                                }
                            }
                        }
                        if let Some((sr, sc, er, ec)) = footer.auto_filter {
                            if sr < total_r && sc < total_c {
                                sh.auto_filter = Some(ExcelAutoFilterRange {
                                    start_row: sr,
                                    start_col: sc,
                                    end_row: er.min(total_r.saturating_sub(1)).max(sr),
                                    end_col: ec.min(total_c.saturating_sub(1)).max(sc),
                                });
                            }
                        }
                        // Ensure drawing-only sheets have enough grid area
                        if !sh.drawings.is_empty() {
                            let mut eff_r = sh.total_rows;
                            let mut eff_c = sh.total_cols;
                            for d in &sh.drawings {
                                eff_r = eff_r.max(d.to_row + 3);
                                eff_c = eff_c.max(d.to_col + 2);
                            }
                            eff_r = eff_r.max(30).min(sh.total_rows.max(500));
                            eff_c = eff_c.max(16).min(sh.total_cols.max(80));
                            if eff_c > sh.total_cols {
                                sh.total_cols = eff_c;
                            }
                            if eff_r > sh.rows.len() {
                                while sh.rows.len() < eff_r {
                                    sh.rows.push(Vec::new());
                                }
                                sh.total_rows = sh.rows.len();
                            }
                        }
                        sh.is_loading_more = false;
                    }
                },
            );
            Some(())
        })();

        if result.is_none() {
            if let Ok(mut sh) = worker_sheet.lock() {
                sh.is_loading_more = false;
            }
        }
        notify_ready(&worker_signal);

        if !cancelled.load(Ordering::Relaxed) {
            if let Some(prewarm_cb) = on_complete_prewarm {
                prewarm_cb();
            }
        }
    });

    if wait_for_first_batch {
        if let Ok(mut done) = ready_signal.0.lock() {
            while !*done {
                done = match ready_signal.1.wait(done) {
                    Ok(g) => g,
                    Err(_) => break,
                };
            }
        }
    }

    sheet_arc
}

fn build_meta_response(
    session_id: &str,
    sheet_names: &[String],
    selected_sheet: &str,
    sheet: &CachedSheet,
    open_ms: u64,
) -> ExcelSheetMetaResponse {
    let streaming_mode = sheet.is_loading_more || sheet.total_rows > STREAMING_ROW_THRESHOLD;
    let sample_rows: Vec<Vec<String>> = sheet.rows.iter().take(60).cloned().collect();

    let (initial_rows, initial_style_rows, initial_raw_cell_values, initial_formulas) =
        if !streaming_mode {
            let mut dense_styles = Vec::with_capacity(sheet.rows.len());
            if sheet.has_styles {
                for r in 0..sheet.rows.len() {
                    if let Some(sr) = sheet.style_rows.get(&r) {
                        dense_styles.push(sr.clone());
                    } else {
                        dense_styles.push(vec![0u16; sheet.total_cols]);
                    }
                }
            }
            (
                Some(sheet.rows.clone()),
                Some(dense_styles),
                Some(sheet.raw_cell_values.clone()),
                Some(sheet.formulas.clone()),
            )
        } else {
            (None, None, None, None)
        };

    ExcelSheetMetaResponse {
        session_id: session_id.to_string(),
        sheet_names: sheet_names.to_vec(),
        selected_sheet: selected_sheet.to_string(),
        total_rows: sheet.total_rows,
        total_cols: sheet.total_cols,
        row_offset: sheet.row_offset,
        col_offset: sheet.col_offset,
        truncated: false,
        streaming_mode,
        is_loading_more: sheet.is_loading_more,
        open_ms,
        merges: sheet.merges.clone(),
        styles: sheet.styles.clone(),
        col_widths: sheet.col_widths.clone(),
        row_heights_sparse: sheet.row_heights.clone(),
        has_styles: sheet.has_styles,
        drawings: sheet.drawings.clone(),
        auto_filter: sheet.auto_filter.clone(),
        sample_rows,
        initial_rows,
        initial_style_rows,
        initial_raw_cell_values,
        initial_formulas,
    }
}

fn load_sheet_into_session(
    session: &mut ExcelWorkbookSession,
    selected_sheet: &str,
) -> Result<Arc<Mutex<CachedSheet>>, String> {
    if let Some(existing) = session.sheets.get(selected_sheet) {
        return Ok(Arc::clone(existing));
    }

    let p = Path::new(&session.file_path);

    if session.ext == "csv" || session.ext == "tsv" {
        let bytes = std::fs::read(p).map_err(|e| format!("Failed to read file: {}", e))?;
        let (decoded, _, _) = encoding_rs::UTF_8.decode(&bytes);
        let content = decoded.trim_start_matches('\u{feff}');
        let delimiter = if session.ext == "tsv" { '\t' } else { ',' };
        let (rows, total_rows, total_cols, _) = parse_delimited_text(content, delimiter, 1_048_576);
        let sheet = Arc::new(Mutex::new(CachedSheet {
            total_rows,
            total_cols,
            row_offset: 0,
            col_offset: 0,
            rows,
            merges: Vec::new(),
            styles: Vec::new(),
            style_rows: HashMap::new(),
            col_widths: Vec::new(),
            row_heights: HashMap::new(),
            has_styles: false,
            drawings: Vec::new(),
            auto_filter: None,
            raw_cell_values: HashMap::new(),
            formulas: HashMap::new(),
            row_order: None,
            is_loading_more: false,
        }));
        session
            .sheets
            .insert(selected_sheet.to_string(), Arc::clone(&sheet));
        return Ok(sheet);
    }

    let workbook = session
        .workbook
        .as_mut()
        .ok_or_else(|| "Workbook not initialized".to_string())?;

    let is_ooxml = session.ext == "xlsx" || session.ext == "xlsm";

    let mut raw_merges: Vec<(u32, u32, u32, u32)> = Vec::new();
    match workbook {
        Sheets::Xlsx(xlsx) => {
            if let Ok(m_list) = xlsx.merge_cells_by_sheet_name(selected_sheet) {
                for m in m_list {
                    raw_merges.push((m.start.0, m.start.1, m.end.0, m.end.1));
                }
            }
        }
        Sheets::Xls(xls) => {
            if let Ok(m_list) = xls.merge_cells_by_sheet_name(selected_sheet) {
                for m in m_list {
                    raw_merges.push((m.start.0, m.start.1, m.end.0, m.end.1));
                }
            }
        }
        _ => {}
    }

    // Read worksheet range (calamine)
    let range = workbook
        .worksheet_range(selected_sheet)
        .map_err(|e| format!("Failed to read sheet '{}': {}", selected_sheet, e))?;

    let (start_r, start_c) = range
        .start()
        .map(|(r, c)| (r as usize, c as usize))
        .unwrap_or((0, 0));
    let (range_rows, range_cols) = range.get_size();

    let pad_rows = if start_r <= 50 { start_r } else { 0 };
    let pad_cols = if start_c <= 50 { start_c } else { 0 };
    let row_offset = start_r - pad_rows;
    let col_offset = start_c - pad_cols;

    let mut total_rows = pad_rows + range_rows;
    let mut total_cols = pad_cols + range_cols;

    // Run streaming OOXML style extraction in parallel with row conversion!
    let (mut rows, mut raw_nums, ooxml_styles) = std::thread::scope(|scope| {
        let style_handle = if is_ooxml {
            let sheet_name_ref = selected_sheet;
            Some(scope.spawn(move || {
                extract_xlsx_styles_streaming(
                    p,
                    sheet_name_ref,
                    row_offset,
                    col_offset,
                    total_rows,
                    total_cols,
                )
            }))
        } else {
            None
        };

        let mut rows: Vec<Vec<String>> = Vec::with_capacity(total_rows);
        let mut raw_nums: Vec<Vec<Option<f64>>> = Vec::with_capacity(total_rows);
        for _ in 0..pad_rows {
            rows.push(vec![String::new(); total_cols]);
            raw_nums.push(vec![None; total_cols]);
        }

        for row in range.rows() {
            let mut r = Vec::with_capacity(total_cols);
            let mut rn = Vec::with_capacity(total_cols);
            for _ in 0..pad_cols {
                r.push(String::new());
                rn.push(None);
            }
            for cell in row {
                let num_val = match cell {
                    Data::Float(f) => Some(*f),
                    Data::Int(i) => Some(*i as f64),
                    _ => None,
                };
                rn.push(num_val);
                r.push(cell_to_string(cell));
            }
            rows.push(r);
            raw_nums.push(rn);
        }

        let styles_res = style_handle.and_then(|h| h.join().ok()).flatten();
        (rows, raw_nums, styles_res)
    });

    // Only parse formulas if the streaming scan actually detected <f> tags (or non-OOXML format)!
    let should_parse_formulas = match &ooxml_styles {
        Some(s) => s.has_formulas,
        None => true,
    };

    let mut formulas: HashMap<String, String> = HashMap::new();
    if should_parse_formulas {
        if let Ok(formula_range) = workbook.worksheet_formula(selected_sheet) {
            let (f_start_r, f_start_c) = formula_range
                .start()
                .map(|(r, c)| (r as usize, c as usize))
                .unwrap_or((0, 0));
            for (rel_r, rel_c, f_str) in formula_range.used_cells() {
                let trimmed = f_str.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let abs_r = f_start_r + rel_r;
                let abs_c = f_start_c + rel_c;
                if abs_r < row_offset || abs_c < col_offset {
                    continue;
                }
                let adj_r = abs_r - row_offset;
                let adj_c = abs_c - col_offset;
                let normalized = if trimmed.starts_with('=') {
                    trimmed.to_string()
                } else {
                    format!("={}", trimmed)
                };
                formulas.insert(format!("{},{}", adj_r, adj_c), normalized);
            }
        }
    }

    let mut merges: Vec<ExcelMergeRange> = Vec::new();
    for (sr, sc, er, ec) in raw_merges {
        let sr = sr as usize;
        let sc = sc as usize;
        let er = er as usize;
        let ec = ec as usize;
        if sr < row_offset || sc < col_offset {
            continue;
        }
        let adj_r = sr - row_offset;
        let adj_c = sc - col_offset;
        if adj_r >= total_rows || adj_c >= total_cols {
            continue;
        }
        let adj_er = er.saturating_sub(row_offset).min(total_rows.saturating_sub(1));
        let adj_ec = ec.saturating_sub(col_offset).min(total_cols.saturating_sub(1));
        let rowspan = adj_er.saturating_sub(adj_r) + 1;
        let colspan = adj_ec.saturating_sub(adj_c) + 1;
        if rowspan > 1 || colspan > 1 {
            merges.push(ExcelMergeRange {
                row: adj_r,
                col: adj_c,
                rowspan,
                colspan,
            });
        }
    }

    let mut raw_cell_values: HashMap<String, String> = HashMap::new();
    let (styles, style_rows, col_widths, row_heights, has_styles, drawings, auto_filter) =
        match ooxml_styles {
            Some(s) => {
                if s.eff_cols > total_cols {
                    total_cols = s.eff_cols;
                    for r in &mut rows {
                        r.resize(total_cols, String::new());
                    }
                    for rn in &mut raw_nums {
                        rn.resize(total_cols, None);
                    }
                }
                if s.eff_rows > rows.len() {
                    total_rows = total_rows.max(s.eff_rows);
                    while rows.len() < s.eff_rows {
                        rows.push(vec![String::new(); total_cols]);
                        raw_nums.push(vec![None; total_cols]);
                    }
                }

                // Apply Excel number formatting only on rows that actually have styles!
                if !s.num_fmts.is_empty() && !s.style_rows.is_empty() {
                    for (&r_idx, s_row) in &s.style_rows {
                        if let (Some(row_vals), Some(n_row)) =
                            (rows.get_mut(r_idx), raw_nums.get(r_idx))
                        {
                            for (c_idx, cell_str) in row_vals.iter_mut().enumerate() {
                                if let Some(num_v) = n_row.get(c_idx).and_then(|v| *v) {
                                    let s_idx = s_row.get(c_idx).copied().unwrap_or(0) as usize;
                                    if let Some(Some(fmt_code)) = s.num_fmts.get(s_idx) {
                                        if let Some(formatted) =
                                            format_excel_number(num_v, fmt_code)
                                        {
                                            if formatted != *cell_str {
                                                raw_cell_values.insert(
                                                    format!("{},{}", r_idx, c_idx),
                                                    cell_str.clone(),
                                                );
                                                *cell_str = formatted;
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                (
                    s.styles,
                    s.style_rows,
                    s.col_widths,
                    s.row_heights,
                    true,
                    s.drawings,
                    s.auto_filter,
                )
            }
            None => (
                Vec::new(),
                HashMap::new(),
                Vec::new(),
                HashMap::new(),
                false,
                Vec::new(),
                None,
            ),
        };

    let sheet = Arc::new(Mutex::new(CachedSheet {
        total_rows: rows.len().max(total_rows),
        total_cols,
        row_offset,
        col_offset,
        rows,
        merges,
        styles,
        style_rows,
        col_widths,
        row_heights,
        has_styles,
        drawings,
        auto_filter,
        raw_cell_values,
        formulas,
        row_order: None,
        is_loading_more: false,
    }));

    session
        .sheets
        .insert(selected_sheet.to_string(), Arc::clone(&sheet));
    Ok(sheet)
}

fn spawn_prewarm_other_sheets(sess_arc: Arc<Mutex<ExcelWorkbookSession>>, skip_sheet: String) {
    let (file_path, shared_strings, theme_styles, cancelled, targets) = {
        let Ok(mut sess) = sess_arc.lock() else {
            return;
        };
        if sess.prewarm_started || sess.cancelled.load(Ordering::Relaxed) {
            return;
        }
        sess.prewarm_started = true;
        let targets: Vec<(String, String)> = sess
            .sheet_names
            .iter()
            .filter(|n| *n != &skip_sheet && !sess.sheets.contains_key(*n))
            .take(3)
            .filter_map(|n| sess.sheet_paths.get(n).map(|p| (n.clone(), p.clone())))
            .collect();
        if targets.is_empty() {
            return;
        }
        (
            sess.file_path.clone(),
            Arc::clone(&sess.shared_strings),
            sess.theme_styles.clone(),
            Arc::clone(&sess.cancelled),
            targets,
        )
    };

    for (name, sheet_path) in targets {
        if cancelled.load(Ordering::Relaxed) {
            break;
        }
        let sh = start_fast_xlsx_sheet_load(
            file_path.clone(),
            sheet_path,
            Arc::clone(&shared_strings),
            theme_styles.clone(),
            Arc::clone(&cancelled),
            false,
            None,
        );
        if let Ok(mut sess) = sess_arc.lock() {
            sess.sheets.entry(name).or_insert(sh);
        }
    }
}

#[tauri::command]
pub async fn open_excel_sheet(
    file_path: String,
    sheet_name: Option<String>,
    session_id: Option<String>,
    force_reload: Option<bool>,
) -> Result<ExcelSheetMetaResponse, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let started = Instant::now();
        let p = Path::new(&file_path);
        if !p.exists() {
            return Err(format!("File not found: {}", file_path));
        }
        let cache_key = workbook_cache_key(p);
        let force = force_reload.unwrap_or(false);
        let sessions = excel_sessions();

        // Try reusing existing session if same file & mtime/size unchanged
        if !force {
            if let Some(ref sid) = session_id {
                if let Some(entry) = sessions.get(sid) {
                    let sess_arc = Arc::clone(entry.value());
                    drop(entry);
                    let mut sess = sess_arc.lock().map_err(|_| "Session lock poisoned")?;
                    if sess.cache_key == cache_key {
                        let target = sheet_name
                            .clone()
                            .filter(|n| sess.sheet_names.contains(n))
                            .unwrap_or_else(|| sess.sheet_names[0].clone());

                        // Fast path: already loaded or pre-warmed!
                        if let Some(existing) = sess.sheets.get(&target) {
                            let sheet = existing.lock().map_err(|_| "Sheet lock poisoned")?;
                            return Ok(build_meta_response(
                                sid,
                                &sess.sheet_names,
                                &target,
                                &sheet,
                                started.elapsed().as_millis() as u64,
                            ));
                        }

                        // Fast single-pass progressive load for .xlsx/.xlsm
                        if let Some(sheet_path) = sess.sheet_paths.get(&target).cloned() {
                            let sh_arc = start_fast_xlsx_sheet_load(
                                sess.file_path.clone(),
                                sheet_path,
                                Arc::clone(&sess.shared_strings),
                                sess.theme_styles.clone(),
                                Arc::clone(&sess.cancelled),
                                true,
                                None,
                            );
                            sess.sheets.insert(target.clone(), Arc::clone(&sh_arc));
                            let sheet = sh_arc.lock().map_err(|_| "Sheet lock poisoned")?;
                            return Ok(build_meta_response(
                                sid,
                                &sess.sheet_names,
                                &target,
                                &sheet,
                                started.elapsed().as_millis() as u64,
                            ));
                        }

                        // Fallback for .xls / .xlsb / .ods / .csv
                        let sheet_arc = load_sheet_into_session(&mut sess, &target)?;
                        let sheet = sheet_arc.lock().map_err(|_| "Sheet lock poisoned")?;
                        return Ok(build_meta_response(
                            sid,
                            &sess.sheet_names,
                            &target,
                            &sheet,
                            started.elapsed().as_millis() as u64,
                        ));
                    }
                }
            }
        }

        // Remove & cancel old session if force-reloading
        if let Some(ref sid) = session_id {
            if let Some((_, old_arc)) = sessions.remove(sid) {
                if let Ok(old) = old_arc.lock() {
                    old.cancelled.store(true, Ordering::Relaxed);
                }
            }
        }

        let ext = p
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        let is_ooxml = ext == "xlsx" || ext == "xlsm";

        // Ultra-fast single-pass progressive path for .xlsx / .xlsm
        if is_ooxml {
            let f = File::open(p).map_err(|e| format!("Failed to open Excel file: {}", e))?;
            let mut archive =
                ZipArchive::new(f).map_err(|e| format!("Invalid XLSX archive: {}", e))?;

            if let Some((sheet_names, sheet_paths)) = parse_xlsx_sheet_list(&mut archive) {
                let theme_styles = load_or_cache_workbook_styles(p, &mut archive);
                let shared_strings = match archive.by_name("xl/sharedStrings.xml") {
                    Ok(ss_entry) => Arc::new(parse_shared_strings_streaming(ss_entry)),
                    Err(_) => Arc::new(Vec::new()),
                };
                drop(archive);

                let target = sheet_name
                    .clone()
                    .filter(|n| sheet_names.contains(n))
                    .unwrap_or_else(|| sheet_names[0].clone());

                if let Some(sheet_path) = sheet_paths.get(&target).cloned() {
                    let cancelled = Arc::new(AtomicBool::new(false));
                    let new_sid = format!(
                        "xl_{}",
                        EXCEL_SESSION_COUNTER.fetch_add(1, Ordering::Relaxed)
                    );

                    let sess_arc = Arc::new(Mutex::new(ExcelWorkbookSession {
                        file_path: file_path.clone(),
                        cache_key,
                        ext,
                        sheet_names: sheet_names.clone(),
                        sheet_paths,
                        shared_strings: Arc::clone(&shared_strings),
                        theme_styles: theme_styles.clone(),
                        workbook: None,
                        sheets: HashMap::new(),
                        cancelled: Arc::clone(&cancelled),
                        prewarm_started: false,
                    }));

                    let prewarm_sess = Arc::clone(&sess_arc);
                    let prewarm_skip = target.clone();
                    let sh_arc = start_fast_xlsx_sheet_load(
                        file_path.clone(),
                        sheet_path,
                        shared_strings,
                        theme_styles,
                        cancelled,
                        true,
                        Some(Box::new(move || {
                            spawn_prewarm_other_sheets(prewarm_sess, prewarm_skip);
                        })),
                    );

                    let resp = {
                        if let Ok(mut s) = sess_arc.lock() {
                            s.sheets.insert(target.clone(), Arc::clone(&sh_arc));
                        }
                        let sheet = sh_arc.lock().map_err(|_| "Sheet lock poisoned")?;
                        build_meta_response(
                            &new_sid,
                            &sheet_names,
                            &target,
                            &sheet,
                            started.elapsed().as_millis() as u64,
                        )
                    };

                    if sessions.len() >= MAX_EXCEL_SESSIONS {
                        if let Some(oldest_key) = sessions.iter().next().map(|e| e.key().clone()) {
                            if let Some((_, old_arc)) = sessions.remove(&oldest_key) {
                                if let Ok(old) = old_arc.lock() {
                                    old.cancelled.store(true, Ordering::Relaxed);
                                }
                            }
                        }
                    }
                    sessions.insert(new_sid, sess_arc);
                    return Ok(resp);
                }
            }
        }

        // Legacy formats (.xls / .xlsb / .ods / .csv / .tsv) via calamine
        let (workbook, sheet_names) = if ext == "csv" || ext == "tsv" {
            let name = p
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("Sheet1")
                .to_string();
            (None, vec![name])
        } else {
            let wb = open_workbook_auto(p)
                .map_err(|e| format!("Failed to open Excel workbook: {}", e))?;
            let names = wb.sheet_names().to_vec();
            if names.is_empty() {
                return Err("Workbook does not contain any sheets.".to_string());
            }
            (Some(wb), names)
        };

        let target = sheet_name
            .filter(|n| sheet_names.contains(n))
            .unwrap_or_else(|| sheet_names[0].clone());

        let mut sess = ExcelWorkbookSession {
            file_path: file_path.clone(),
            cache_key,
            ext,
            sheet_names,
            sheet_paths: HashMap::new(),
            shared_strings: Arc::new(Vec::new()),
            theme_styles: None,
            workbook,
            sheets: HashMap::new(),
            cancelled: Arc::new(AtomicBool::new(false)),
            prewarm_started: true,
        };

        let sheet_arc = load_sheet_into_session(&mut sess, &target)?;
        let new_sid = format!(
            "xl_{}",
            EXCEL_SESSION_COUNTER.fetch_add(1, Ordering::Relaxed)
        );

        let resp = {
            let sheet = sheet_arc.lock().map_err(|_| "Sheet lock poisoned")?;
            build_meta_response(
                &new_sid,
                &sess.sheet_names,
                &target,
                &sheet,
                started.elapsed().as_millis() as u64,
            )
        };

        if sessions.len() >= MAX_EXCEL_SESSIONS {
            if let Some(oldest_key) = sessions.iter().next().map(|e| e.key().clone()) {
                sessions.remove(&oldest_key);
            }
        }
        sessions.insert(new_sid, Arc::new(Mutex::new(sess)));
        Ok(resp)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn get_excel_load_status(
    session_id: String,
    sheet_name: String,
) -> Result<ExcelLoadStatusResponse, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let sess_arc = excel_sessions()
            .get(&session_id)
            .map(|e| Arc::clone(e.value()))
            .ok_or_else(|| format!("Excel session not found: {}", session_id))?;

        let sheet_arc = {
            let sess = sess_arc.lock().map_err(|_| "Session lock poisoned")?;
            sess.sheets
                .get(&sheet_name)
                .map(Arc::clone)
                .ok_or_else(|| format!("Sheet '{}' not loaded", sheet_name))?
        };

        let sheet = sheet_arc.lock().map_err(|_| "Sheet lock poisoned")?;
        Ok(ExcelLoadStatusResponse {
            total_rows: sheet.total_rows,
            total_cols: sheet.total_cols,
            is_loading_more: sheet.is_loading_more,
            merges: if sheet.is_loading_more {
                Vec::new()
            } else {
                sheet.merges.clone()
            },
            auto_filter: if sheet.is_loading_more {
                None
            } else {
                sheet.auto_filter.clone()
            },
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn get_excel_sheet_rows(
    session_id: String,
    sheet_name: String,
    start_row: usize,
    count: usize,
) -> Result<ExcelSheetRowsPage, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let sess_arc = excel_sessions()
            .get(&session_id)
            .map(|e| Arc::clone(e.value()))
            .ok_or_else(|| format!("Excel session not found: {}", session_id))?;

        let sheet_arc = {
            let sess = sess_arc.lock().map_err(|_| "Session lock poisoned")?;
            sess.sheets
                .get(&sheet_name)
                .map(Arc::clone)
                .ok_or_else(|| format!("Sheet '{}' not loaded in session", sheet_name))?
        };

        let sheet = sheet_arc.lock().map_err(|_| "Sheet lock poisoned")?;
        let total = sheet.rows.len();
        if start_row >= total || count == 0 {
            return Ok(ExcelSheetRowsPage {
                start_row,
                total_rows: total,
                rows: Vec::new(),
                style_rows: HashMap::new(),
                raw_cell_values: HashMap::new(),
                formulas: HashMap::new(),
            });
        }

        let end_row = (start_row + count).min(total);
        let mut out_rows = Vec::with_capacity(end_row - start_row);
        let mut out_styles = HashMap::new();
        let mut out_raw = HashMap::new();
        let mut out_formulas = HashMap::new();

        let has_formulas = !sheet.formulas.is_empty();
        let has_raw = !sheet.raw_cell_values.is_empty();

        for disp_r in start_row..end_row {
            let src_r = match &sheet.row_order {
                Some(order) => order.get(disp_r).copied().unwrap_or(disp_r),
                None => disp_r,
            };
            if let Some(r_vec) = sheet.rows.get(src_r) {
                out_rows.push(r_vec.clone());
            } else {
                out_rows.push(Vec::new());
            }
            if let Some(sr) = sheet.style_rows.get(&src_r) {
                out_styles.insert(disp_r, sr.clone());
            }
            if has_formulas {
                for c in 0..sheet.total_cols {
                    let k = format!("{},{}", src_r, c);
                    if let Some(f) = sheet.formulas.get(&k) {
                        out_formulas.insert(format!("{},{}", disp_r, c), f.clone());
                    }
                }
            }
            if has_raw {
                for c in 0..sheet.total_cols {
                    let k = format!("{},{}", src_r, c);
                    if let Some(rv) = sheet.raw_cell_values.get(&k) {
                        out_raw.insert(format!("{},{}", disp_r, c), rv.clone());
                    }
                }
            }
        }

        Ok(ExcelSheetRowsPage {
            start_row,
            total_rows: total,
            rows: out_rows,
            style_rows: out_styles,
            raw_cell_values: out_raw,
            formulas: out_formulas,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn search_excel_sheet(
    session_id: String,
    sheet_name: String,
    query: String,
    max_hits: Option<usize>,
) -> Result<ExcelSearchResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let started = Instant::now();
        let q = query.trim().to_lowercase();
        if q.is_empty() {
            return Ok(ExcelSearchResult {
                hits: Vec::new(),
                total_found: 0,
                truncated: false,
                elapsed_ms: 0,
            });
        }
        let cap = max_hits.unwrap_or(5_000).max(1);

        let sess_arc = excel_sessions()
            .get(&session_id)
            .map(|e| Arc::clone(e.value()))
            .ok_or_else(|| format!("Excel session not found: {}", session_id))?;

        let sheet_arc = {
            let sess = sess_arc.lock().map_err(|_| "Session lock poisoned")?;
            sess.sheets
                .get(&sheet_name)
                .map(Arc::clone)
                .ok_or_else(|| format!("Sheet '{}' not loaded", sheet_name))?
        };

        let sheet = sheet_arc.lock().map_err(|_| "Sheet lock poisoned")?;
        let mut hits = Vec::new();
        let mut total_found = 0usize;
        let mut truncated = false;
        let is_ascii_q = q.is_ascii();
        let q_bytes = q.as_bytes();

        let total = sheet.rows.len();
        for disp_r in 0..total {
            let src_r = match &sheet.row_order {
                Some(order) => order.get(disp_r).copied().unwrap_or(disp_r),
                None => disp_r,
            };
            let Some(row) = sheet.rows.get(src_r) else {
                continue;
            };
            for (c, cell) in row.iter().enumerate() {
                if cell.is_empty() {
                    continue;
                }
                let matched = if is_ascii_q && cell.is_ascii() {
                    cell.as_bytes()
                        .windows(q_bytes.len())
                        .any(|w| w.eq_ignore_ascii_case(q_bytes))
                } else {
                    cell.to_lowercase().contains(&q)
                };
                if matched {
                    total_found += 1;
                    if hits.len() < cap {
                        hits.push(ExcelSearchHit { row: disp_r, col: c });
                    } else {
                        truncated = true;
                    }
                }
            }
        }

        Ok(ExcelSearchResult {
            hits,
            total_found,
            truncated,
            elapsed_ms: started.elapsed().as_millis() as u64,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

fn classify_cell_for_sort(raw: &str) -> (u8, f64) {
    let s = raw.trim();
    if s.is_empty() {
        return (3, 0.0);
    }
    if s.eq_ignore_ascii_case("TRUE") {
        return (2, 1.0);
    }
    if s.eq_ignore_ascii_case("FALSE") {
        return (2, 0.0);
    }
    let cleaned: String = s
        .trim_start_matches(|c: char| matches!(c, '₩' | '$' | '€' | '£' | '¥' | ' '))
        .trim_end_matches(|c: char| matches!(c, '%' | ' '))
        .chars()
        .filter(|&c| c != ',')
        .collect();
    if let Ok(n) = cleaned.parse::<f64>() {
        if n.is_finite() {
            return (0, n);
        }
    }
    (1, 0.0)
}

#[tauri::command]
pub async fn sort_excel_sheet(
    session_id: String,
    sheet_name: String,
    col: Option<usize>,
    dir: Option<String>,
) -> Result<ExcelSortResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let started = Instant::now();
        let sess_arc = excel_sessions()
            .get(&session_id)
            .map(|e| Arc::clone(e.value()))
            .ok_or_else(|| format!("Excel session not found: {}", session_id))?;

        let sheet_arc = {
            let sess = sess_arc.lock().map_err(|_| "Session lock poisoned")?;
            sess.sheets
                .get(&sheet_name)
                .map(Arc::clone)
                .ok_or_else(|| format!("Sheet '{}' not loaded", sheet_name))?
        };

        let mut sheet = sheet_arc.lock().map_err(|_| "Sheet lock poisoned")?;
        let total = sheet.rows.len();

        let Some(sort_col) = col else {
            sheet.row_order = None;
            return Ok(ExcelSortResult {
                total_rows: total,
                elapsed_ms: started.elapsed().as_millis() as u64,
            });
        };

        if total <= 1 {
            return Ok(ExcelSortResult {
                total_rows: total,
                elapsed_ms: started.elapsed().as_millis() as u64,
            });
        }

        let desc = dir.as_deref() == Some("desc");
        let header_count = sheet
            .auto_filter
            .as_ref()
            .map(|af| af.start_row + 1)
            .unwrap_or(1)
            .min(total);
        let body_end = sheet
            .auto_filter
            .as_ref()
            .map(|af| (af.end_row + 1).min(total))
            .unwrap_or(total);

        let mut body_indices: Vec<usize> = (header_count..body_end).collect();
        body_indices.sort_by(|&ia, &ib| {
            let sa = sheet
                .rows
                .get(ia)
                .and_then(|r| r.get(sort_col))
                .map(|s| s.as_str())
                .unwrap_or("");
            let sb = sheet
                .rows
                .get(ib)
                .and_then(|r| r.get(sort_col))
                .map(|s| s.as_str())
                .unwrap_or("");
            let (ra, na) = classify_cell_for_sort(sa);
            let (rb, nb) = classify_cell_for_sort(sb);

            // Empty cells always go to the bottom
            if ra == 3 && rb == 3 {
                return ia.cmp(&ib);
            }
            if ra == 3 {
                return CmpOrdering::Greater;
            }
            if rb == 3 {
                return CmpOrdering::Less;
            }

            let ord = if ra != rb {
                ra.cmp(&rb)
            } else if ra == 0 || ra == 2 {
                na.partial_cmp(&nb).unwrap_or(CmpOrdering::Equal)
            } else {
                sa.to_lowercase().cmp(&sb.to_lowercase())
            };

            let directed = if desc { ord.reverse() } else { ord };
            if directed == CmpOrdering::Equal {
                ia.cmp(&ib)
            } else {
                directed
            }
        });

        let mut order = Vec::with_capacity(total);
        for r in 0..header_count {
            order.push(r);
        }
        order.extend(body_indices);
        for r in body_end..total {
            order.push(r);
        }
        sheet.row_order = Some(order);

        Ok(ExcelSortResult {
            total_rows: total,
            elapsed_ms: started.elapsed().as_millis() as u64,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn close_excel_session(session_id: String) {
    if let Some((_, sess_arc)) = excel_sessions().remove(&session_id) {
        if let Ok(sess) = sess_arc.lock() {
            sess.cancelled.store(true, Ordering::Relaxed);
        }
    }
}

#[cfg(test)]
mod streaming_tests {
    use super::*;

    #[test]
    fn test_real_100mb_excel_streaming_if_present() {
        let sample = Path::new("..\\test_100mb_3sheets.xlsx");
        if !sample.exists() {
            return;
        }
        tauri::async_runtime::block_on(async {
            let meta1 = open_excel_sheet(
                sample.to_string_lossy().to_string(),
                None,
                None,
                None,
            )
            .await
            .unwrap();
            println!(
                "[100MB Excel v3] Sheet 1 '{}' FIRST SCREEN ready: {} rows x {} cols in {} ms (is_loading_more={})",
                meta1.selected_sheet, meta1.total_rows, meta1.total_cols, meta1.open_ms, meta1.is_loading_more
            );
            assert!(meta1.total_rows >= 1_500);
            assert!(meta1.open_ms < 2_000, "First screen should open super fast!");

            // Wait for background full load to complete
            let t_bg = Instant::now();
            loop {
                let st = get_excel_load_status(meta1.session_id.clone(), meta1.selected_sheet.clone())
                    .await
                    .unwrap();
                if !st.is_loading_more {
                    println!(
                        "[100MB Excel v3] Sheet 1 FULL load complete: {} rows in {} ms total",
                        st.total_rows,
                        meta1.open_ms + t_bg.elapsed().as_millis() as u64
                    );
                    assert!(st.total_rows > 100_000);
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(50));
            }

            let t_page = Instant::now();
            let page = get_excel_sheet_rows(
                meta1.session_id.clone(),
                meta1.selected_sheet.clone(),
                100_000,
                100,
            )
            .await
            .unwrap();
            println!(
                "[100MB Excel v3] Fetched 100 rows at row 100,000 in {} us",
                t_page.elapsed().as_micros()
            );
            assert_eq!(page.rows.len(), 100);

            // Switch to Sheet 2 (already pre-warming or instant first screen!)
            let meta2 = open_excel_sheet(
                sample.to_string_lossy().to_string(),
                Some(meta1.sheet_names[1].clone()),
                Some(meta1.session_id.clone()),
                None,
            )
            .await
            .unwrap();
            println!(
                "[100MB Excel v3] Sheet 2 '{}' tab switch: {} rows in {} ms (is_loading_more={})",
                meta2.selected_sheet, meta2.total_rows, meta2.open_ms, meta2.is_loading_more
            );
            assert!(meta2.open_ms < 2_000);

            close_excel_session(meta1.session_id);
        });
    }
}

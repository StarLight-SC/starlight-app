#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use chrono::{DateTime, Duration as ChronoDuration, Utc};
use serde::Serialize;
use futures_util::{SinkExt, StreamExt};
use tokio_tungstenite::{connect_async, tungstenite::{client::IntoClientRequest, http::header::AUTHORIZATION, http::HeaderValue, Message}};
use std::{
    fs::File,
    io::{BufRead, BufReader, Seek, SeekFrom, Write},
    path::PathBuf,
    sync::{atomic::{AtomicBool, Ordering}, Arc, Mutex},
    thread,
    time::{Duration, Instant},
};

#[derive(Clone, Serialize)]
struct VerifiedCommerce { line: String, line_number: u64, location: Option<String> }

#[derive(Clone)]
struct CachedLocation { hierarchy: Option<Vec<String>>, balance: i64, captured_at: Instant }

fn commerce_kind(line: &str) -> Option<&'static str> {
    if line.contains("SendCommodityBuyRequest") { Some("buy") }
    else if line.contains("SendCommoditySellRequest") { Some("sell") }
    else { None }
}

fn failed_commerce_kind(line: &str) -> Option<&'static str> {
    if !line.contains("RmToken_CommodityTransactionResponse") || !line.contains("[Error]") { return None; }
    if line.contains("type[Buying]") { Some("buy") }
    else if line.contains("type[Selling]") { Some("sell") }
    else { None }
}

fn current_location(location: &Arc<Mutex<Option<CachedLocation>>>) -> Option<String> {
    let cached = location.lock().ok()?.clone()?;
    if cached.captured_at.elapsed() > Duration::from_secs(8) { return None; }
    Some(cached.hierarchy.as_ref()?.join(" / "))
}

fn current_balance(location: &Arc<Mutex<Option<CachedLocation>>>) -> Option<i64> {
    let cached = location.lock().ok()?.clone()?;
    if cached.captured_at.elapsed() > Duration::from_secs(8) { return None; }
    Some(cached.balance)
}

fn commerce_amount(line: &str, kind: &str) -> Option<i64> {
    let field = if kind == "buy" { "price[" } else { "amount[" };
    let value = line.split_once(field)?.1.split(']').next()?.trim().parse::<f64>().ok()?;
    if value <= 0.0 { None } else { Some(value.round() as i64) }
}

fn balance_confirms_trade(before: Option<i64>, after: Option<i64>, expected: Option<i64>, kind: &str) -> bool {
    let (Some(before), Some(after), Some(expected)) = (before, after, expected) else { return false; };
    let actual = after - before;
    let direction_matches = if kind == "buy" { actual < 0 } else { actual > 0 };
    direction_matches && actual.unsigned_abs().abs_diff(expected as u64) <= 2
}
use tauri::{AppHandle, Emitter, Manager, State};

const DEFAULT_LOG_PATH: &str =
    r"C:\Program Files\Roberts Space Industries\StarCitizen\LIVE\Game.log";
const CREDENTIAL_SERVICE: &str = "Starlight Companion";
const CREDENTIAL_USER: &str = "telemetry-passphrase";
const RECOVERY_HOURS: i64 = 168;


#[derive(Clone, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct RefineryOcrConfig {
    enabled: bool,
    display_index: usize,
    interval_ms: u64,
    #[serde(default)]
    executable_path: String,
    #[serde(default)]
    regions: Vec<RefineryOcrRegion>,
    #[serde(default)]
    confirmed_regions: Vec<RefineryOcrRegion>,
}

#[derive(Clone, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct RefineryOcrRegion { id: String, label: String, x: f32, y: f32, width: f32, height: f32 }


impl Default for RefineryOcrConfig {
    fn default() -> Self {
        Self { enabled: false, display_index: 0, interval_ms: 2500, executable_path: String::new(), regions: Vec::new(), confirmed_regions: Vec::new() }
    }
}

struct RefineryOcrState {
    config: Arc<Mutex<RefineryOcrConfig>>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RefineryOcrCapture {
    text: String,
    image_data_url: String,
    frames_captured: usize,
    frames_recognized: usize,
    width: u32,
    height: u32,
    captured_at: String,
}

#[tauri::command]
fn load_ocr_reference_image(path: String) -> Result<String, String> {
    let image_path = std::path::PathBuf::from(path.trim());
    if !image_path.is_file() {
        return Err("No se encontró el archivo de imagen seleccionado.".into());
    }
    let extension = image_path.extension().and_then(|value| value.to_str()).unwrap_or("").to_ascii_lowercase();
    let mime = match extension.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        _ => return Err("Formato no compatible. Selecciona una imagen PNG o JPG.".into()),
    };
    let metadata = std::fs::metadata(&image_path).map_err(|error| error.to_string())?;
    if metadata.len() > 25 * 1024 * 1024 {
        return Err("La imagen supera el límite de 25 MB.".into());
    }
    let bytes = std::fs::read(&image_path).map_err(|error| format!("No se pudo leer la captura: {error}"))?;
    Ok(format!("data:{mime};base64,{}", encode_base64(&bytes)))
}

fn encode_base64(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut encoded = String::with_capacity((bytes.len() + 2) / 3 * 4);
    for chunk in bytes.chunks(3) {
        let a = chunk[0] as u32;
        let b = chunk.get(1).copied().unwrap_or(0) as u32;
        let c = chunk.get(2).copied().unwrap_or(0) as u32;
        let value = (a << 16) | (b << 8) | c;
        encoded.push(TABLE[((value >> 18) & 0x3f) as usize] as char);
        encoded.push(TABLE[((value >> 12) & 0x3f) as usize] as char);
        encoded.push(if chunk.len() > 1 { TABLE[((value >> 6) & 0x3f) as usize] as char } else { '=' });
        encoded.push(if chunk.len() > 2 { TABLE[(value & 0x3f) as usize] as char } else { '=' });
    }
    encoded
}


#[cfg(target_os = "windows")]
#[derive(Default)]
struct OcrCaptureBuffer {
    frames: Vec<(u32, u32, Vec<u8>)>,
    last_frame_at: Option<Instant>,
}

#[cfg(target_os = "windows")]
struct OcrWindowCapture { output: Arc<Mutex<OcrCaptureBuffer>> }

#[cfg(target_os = "windows")]
impl windows_capture::capture::GraphicsCaptureApiHandler for OcrWindowCapture {
    type Flags = Arc<Mutex<OcrCaptureBuffer>>;
    type Error = Box<dyn std::error::Error + Send + Sync>;

    fn new(ctx: windows_capture::capture::Context<Self::Flags>) -> Result<Self, Self::Error> {
        Ok(Self { output: ctx.flags })
    }

    fn on_frame_arrived(&mut self, frame: &mut windows_capture::frame::Frame, _control: windows_capture::graphics_capture_api::InternalCaptureControl) -> Result<(), Self::Error> {
        let mut output = self.output.lock().map_err(|_| "No se pudo guardar el fotograma OCR")?;
        if output.frames.len() >= 5
            || output.last_frame_at.map(|last| last.elapsed() < Duration::from_millis(250)).unwrap_or(false)
        {
            return Ok(());
        }
        let width = frame.width();
        let height = frame.height();
        let mut buffer = frame.buffer()?;
        let pixels = buffer.as_nopadding_buffer()?.to_vec();
        output.frames.push((width, height, pixels));
        output.last_frame_at = Some(Instant::now());
        Ok(())
    }
}

#[cfg(target_os = "windows")]
fn star_citizen_process_ids() -> Vec<u32> {
    use sysinfo::System;
    let mut system = System::new_all();
    system.refresh_processes();
    system.processes().iter()
        .filter(|(_, process)| process.name().eq_ignore_ascii_case("StarCitizen.exe"))
        .map(|(pid, _)| pid.as_u32())
        .collect()
}

#[cfg(target_os = "windows")]
fn find_star_citizen_window() -> Result<windows_capture::window::Window, String> {
    use windows::Win32::UI::WindowsAndMessaging::GetWindowThreadProcessId;
    use windows_capture::window::Window;

    let process_ids = star_citizen_process_ids();
    if process_ids.is_empty() {
        return Err("PROCESO_NO_ENCONTRADO: StarCitizen.exe no está ejecutándose.".into());
    }

    let mut candidates = Window::enumerate().map_err(|e| format!("No se pudieron enumerar ventanas: {e}"))?
        .into_iter()
        .filter(|window| {
            let mut process_id = 0u32;
            unsafe { GetWindowThreadProcessId(windows::Win32::Foundation::HWND(window.as_raw_hwnd()), Some(&mut process_id)); }
            process_ids.contains(&process_id)
        })
        .filter(|window| window.rect().map(|rect| rect.right - rect.left >= 800 && rect.bottom - rect.top >= 450).unwrap_or(false))
        .collect::<Vec<_>>();
    candidates.sort_by_key(|window| {
        window.rect().map(|rect| std::cmp::Reverse((rect.right - rect.left) as i64 * (rect.bottom - rect.top) as i64)).unwrap_or(std::cmp::Reverse(0))
    });
    candidates.into_iter().next().ok_or_else(|| "VENTANA_NO_CAPTURABLE: StarCitizen.exe está ejecutándose, pero todavía no tiene una ventana visible y capturable.".into())
}

#[cfg(target_os = "windows")]
fn refinery_ocr_quality(text: &str) -> usize {
    let lower = text.to_ascii_lowercase();
    let keywords = ["processing", "procesando", "work order", "orden", "time remaining", "tiempo", "material", "calidad", "quality", "yield", "produc", "cscu", "scu", "precio total"];
    let keyword_score = keywords.iter().filter(|word| lower.contains(**word)).count() * 80;
    let useful_chars = text.chars().filter(|character| character.is_alphanumeric()).count();
    let numeric_groups = text.split_whitespace().filter(|part| part.chars().any(|c| c.is_ascii_digit())).count() * 3;
    keyword_score + useful_chars + numeric_groups
}

#[cfg(target_os = "windows")]
fn recognize_refinery_image_rows(
    image: &image::DynamicImage,
    engine: &windows::Media::Ocr::OcrEngine,
) -> Result<Vec<(f32, f32, String)>, String> {
    use windows::{Graphics::Imaging::BitmapDecoder, Storage::Streams::{DataWriter, InMemoryRandomAccessStream}};
    let mut png = std::io::Cursor::new(Vec::new());
    image.write_to(&mut png, image::ImageFormat::Png).map_err(|e| e.to_string())?;
    let stream = InMemoryRandomAccessStream::new().map_err(|e| e.to_string())?;
    let writer = DataWriter::CreateDataWriter(&stream).map_err(|e| e.to_string())?;
    writer.WriteBytes(png.get_ref()).map_err(|e| e.to_string())?;
    writer.StoreAsync().map_err(|e| e.to_string())?.get().map_err(|e| e.to_string())?;
    writer.FlushAsync().map_err(|e| e.to_string())?.get().map_err(|e| e.to_string())?;
    writer.DetachStream().map_err(|e| e.to_string())?;
    stream.Seek(0).map_err(|e| e.to_string())?;
    let decoder = BitmapDecoder::CreateAsync(&stream).map_err(|e| e.to_string())?.get().map_err(|e| e.to_string())?;
    let bitmap = decoder.GetSoftwareBitmapAsync().map_err(|e| e.to_string())?.get().map_err(|e| e.to_string())?;
    let result = engine.RecognizeAsync(&bitmap).map_err(|e| e.to_string())?.get().map_err(|e| e.to_string())?;
    // Rebuild visual rows from word bounding boxes instead of trusting the
    // OCR engine's reading order. Refinery tables contain several columns and
    // Windows OCR may return those columns as separate text lines.
    let ocr_lines = result.Lines().map_err(|e| e.to_string())?;
    let count = ocr_lines.Size().map_err(|e| e.to_string())?;
    // Keep each OCR word's full bounding box. The OCR engine's own line
    // grouping is unreliable on the refinery table: columns can be returned
    // as separate lines even when they share the same visual row.
    let mut words: Vec<(f32, f32, f32, f32, f32, String)> = Vec::new();
    for index in 0..count {
        let line = ocr_lines.GetAt(index).map_err(|e| e.to_string())?;
        let line_words = line.Words().map_err(|e| e.to_string())?;
        let word_count = line_words.Size().map_err(|e| e.to_string())?;
        for word_index in 0..word_count {
            let word = line_words.GetAt(word_index).map_err(|e| e.to_string())?;
            let text = word.Text().map_err(|e| e.to_string())?.to_string();
            if text.trim().is_empty() { continue; }
            let rect = word.BoundingRect().map_err(|e| e.to_string())?;
            words.push((rect.Y, rect.Y + rect.Height, rect.X, rect.X + rect.Width, rect.Height, text.trim().to_string()));
        }
    }
    words.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal)
        .then_with(|| a.2.partial_cmp(&b.2).unwrap_or(std::cmp::Ordering::Equal)));

    // Cluster by vertical-box overlap, not by OCR line index or fixed pixels.
    // This adapts to UI scaling and keeps adjacent material rows separate.
    // Word X coordinates are retained to rebuild every row left-to-right.
    let mut rows: Vec<(f32, f32, f32, Vec<(f32, f32, String)>)> = Vec::new();
    for (top, bottom, x, right, height, text) in words {
        let mut best: Option<(usize, f32)> = None;
        for (row_index, row) in rows.iter().enumerate() {
            let overlap = (bottom.min(row.1) - top.max(row.0)).max(0.0);
            let overlap_ratio = overlap / height.min(row.2).max(1.0);
            if overlap_ratio >= 0.35 && best.map(|(_, score)| overlap_ratio > score).unwrap_or(true) {
                best = Some((row_index, overlap_ratio));
            }
        }
        if let Some((row_index, _)) = best {
            let row = &mut rows[row_index];
            row.0 = row.0.min(top);
            row.1 = row.1.max(bottom);
            row.2 = row.2.max(height);
            row.3.push((x, right, text));
        } else {
            rows.push((top, bottom, height, vec![(x, right, text)]));
        }
    }
    rows.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal));
    let mut lines = Vec::with_capacity(rows.len());
    // Split a visual Y-row into independent horizontal panel segments. A large
    // horizontal gap is a panel boundary, not a continuation of the same text.
    // Refinery tables place material names, quality and production values in
    // separate columns. Keep those cells in the same visual OCR row even when
    // the horizontal gap is wider than ordinary word spacing. Large gaps still
    // split genuinely separate UI panels.
    let panel_gap = (image.width() as f32 * 0.025).max(image.height() as f32 * 0.025);
    for (top, bottom, _, mut row_words) in rows {
        row_words.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal));
        let mut segment: Vec<(f32, f32, String)> = Vec::new();
        let mut previous_right: Option<f32> = None;
        let mut flush_segment = |segment: &mut Vec<(f32, f32, String)>| {
            if segment.is_empty() { return; }
            let left = segment.first().map(|item| item.0).unwrap_or(0.0);
            let mut text = String::new();
            let mut prior_right: Option<f32> = None;
            for (word_left, word_right, word) in std::mem::take(segment) {
                if let Some(right_edge) = prior_right {
                    let gap = (word_left - right_edge).max(0.0);
                    let char_width = ((word_right - word_left) / word.chars().count().max(1) as f32).max(1.0);
                    // Keep visible column gaps; a single-space join destroys table layout.
                    let spaces = if gap > char_width * 1.6 { ((gap / char_width).round() as usize).clamp(2, 12) } else { 1 };
                    text.push_str(&" ".repeat(spaces));
                }
                text.push_str(&word);
                prior_right = Some(word_right);
            }
            if !text.trim().is_empty() {
                lines.push((((top + bottom) / 2.0 / image.height() as f32) * 1000.0,
                    (left / image.width() as f32) * 1000.0, text));
            }
        };
        for (x, right, text) in row_words {
            if let Some(previous) = previous_right {
                if x - previous > panel_gap { flush_segment(&mut segment); }
            }
            previous_right = Some(right);
            segment.push((x, right, text));
        }
        flush_segment(&mut segment);
    }
    lines.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal)
        .then_with(|| a.1.partial_cmp(&b.1).unwrap_or(std::cmp::Ordering::Equal)));
    Ok(lines)
}

#[cfg(target_os = "windows")]
fn recognize_refinery_image_positioned(
    image: &image::DynamicImage,
    engine: &windows::Media::Ocr::OcrEngine,
    regions: &[RefineryOcrRegion],
) -> Result<Vec<(f32, f32, String)>, String> {
    if regions.is_empty() {
        return recognize_refinery_image_rows(image, engine);
    }

    let mut output = Vec::new();
    for region in regions {
        if region.label.to_ascii_uppercase().contains("IGNORAR") { continue; }
        let x = (region.x.clamp(0.0, 1.0) * image.width() as f32).round() as u32;
        let y = (region.y.clamp(0.0, 1.0) * image.height() as f32).round() as u32;
        let width = (region.width.clamp(0.0, 1.0) * image.width() as f32).round() as u32;
        let height = (region.height.clamp(0.0, 1.0) * image.height() as f32).round() as u32;
        if width < 8 || height < 8 || x >= image.width() || y >= image.height() { continue; }
        let crop_width = width.min(image.width() - x);
        let crop_height = height.min(image.height() - y);
        let crop = image.crop_imm(x, y, crop_width, crop_height);
        let rows = recognize_refinery_image_rows(&crop, engine)?;
        if rows.is_empty() { continue; }

        // Keep the crop's real word-row coordinates in the coordinate space
        // of the complete game window. Do not flatten to text before voting.
        output.push((
            (y as f32 / image.height() as f32) * 1000.0,
            (x as f32 / image.width() as f32) * 1000.0,
            format!("[{}]", region.label),
        ));
        for (local_y, local_x, text) in rows {
            let global_y = ((y as f32 + local_y / 1000.0 * crop_height as f32)
                / image.height() as f32) * 1000.0;
            let global_x = ((x as f32 + local_x / 1000.0 * crop_width as f32)
                / image.width() as f32) * 1000.0;
            output.push((global_y, global_x, text));
        }
    }
    output.sort_by(|left, right| left.0.partial_cmp(&right.0)
        .unwrap_or(std::cmp::Ordering::Equal)
        .then_with(|| left.1.partial_cmp(&right.1).unwrap_or(std::cmp::Ordering::Equal)));
    Ok(output)
}

#[cfg(target_os = "windows")]
fn recognize_refinery_image(
    image: &image::DynamicImage,
    engine: &windows::Media::Ocr::OcrEngine,
    regions: &[RefineryOcrRegion],
) -> Result<String, String> {
    Ok(recognize_refinery_image_positioned(image, engine, regions)?
        .into_iter().map(|(_, _, text)| text).collect::<Vec<_>>().join("\n"))
}

fn refinery_ocr_normalize(value: &str) -> String {
    value.chars().filter(|character| character.is_alphanumeric()).flat_map(char::to_uppercase).collect()
}

fn refinery_ocr_edit_distance(left: &str, right: &str) -> usize {
    let left: Vec<char> = left.chars().collect();
    let right: Vec<char> = right.chars().collect();
    let mut previous: Vec<usize> = (0..=right.len()).collect();
    for (row, left_char) in left.iter().enumerate() {
        let mut current = vec![row + 1; right.len() + 1];
        for (column, right_char) in right.iter().enumerate() {
            current[column + 1] = (previous[column + 1] + 1)
                .min(current[column] + 1)
                .min(previous[column] + if left_char != right_char { 1 } else { 0 });
        }
        previous = current;
    }
    previous[right.len()]
}

/// Combines a multi-frame burst. Y-position identifies the same visual row;
/// fuzzy text grouping votes away OCR substitutions and keeps the richest tie.
fn merge_refinery_ocr_frames(frames: &[Vec<(f32, f32, String)>]) -> String {
    struct RowGroup {
        y_sum: f32,
        y_count: usize,
        x_sum: f32,
        x_count: usize,
        variants: Vec<(String, usize)>,
        seen_frames: std::collections::HashSet<usize>,
    }
    let mut groups: Vec<RowGroup> = Vec::new();
    for (frame_index, frame) in frames.iter().enumerate() {
        for (y, x, text) in frame {
            let group_index = groups.iter().enumerate()
                .filter(|(_, group)| !group.seen_frames.contains(&frame_index))
                .map(|(index, group)| (index, ((group.y_sum / group.y_count as f32 - *y).abs(), (group.x_sum / group.x_count as f32 - *x).abs())))
                .filter(|(_, (dy, dx))| *dy <= 30.0 && *dx <= 45.0)
                .min_by(|left, right| (left.1.0 + left.1.1).partial_cmp(&(right.1.0 + right.1.1)).unwrap_or(std::cmp::Ordering::Equal))
                .map(|(index, _)| index);
            let index = group_index.unwrap_or_else(|| {
                groups.push(RowGroup { y_sum: 0.0, y_count: 0, x_sum: 0.0, x_count: 0, variants: Vec::new(), seen_frames: std::collections::HashSet::new() });
                groups.len() - 1
            });
            let group = &mut groups[index];
            group.y_sum += *y;
            group.y_count += 1;
            group.x_sum += *x;
            group.x_count += 1;
            group.seen_frames.insert(frame_index);
            let normalized = refinery_ocr_normalize(text);
            let variant_index = group.variants.iter().position(|(existing, _)| {
                let candidate = refinery_ocr_normalize(existing);
                let longest = candidate.len().max(normalized.len());
                longest > 0 && refinery_ocr_edit_distance(&candidate, &normalized) as f32 / longest as f32 <= 0.35
            });
            if let Some(variant_index) = variant_index {
                let (representative, count) = &mut group.variants[variant_index];
                *count += 1;
                if text.chars().count() > representative.chars().count() {
                    *representative = text.clone();
                }
            } else {
                group.variants.push((text.clone(), 1));
            }
        }
    }
    groups.sort_by(|left, right| {
        (left.y_sum / left.y_count as f32)
            .partial_cmp(&(right.y_sum / right.y_count as f32))
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| (left.x_sum / left.x_count as f32)
                .partial_cmp(&(right.x_sum / right.x_count as f32))
                .unwrap_or(std::cmp::Ordering::Equal))
    });
    groups.into_iter().filter_map(|group| {
        group.variants.into_iter().max_by(|left, right| {
            left.1.cmp(&right.1)
                .then_with(|| left.0.len().cmp(&right.0.len()))
        }).map(|(text, _)| text)
    }).collect::<Vec<_>>().join("\n")
}


fn refinery_context_normalize(value: &str) -> String {
    value.to_lowercase().chars().filter_map(|character| match character {
        'á' | 'à' | 'ä' => Some('a'),
        'é' | 'è' | 'ë' => Some('e'),
        'í' | 'ì' | 'ï' => Some('i'),
        'ó' | 'ò' | 'ö' => Some('o'),
        'ú' | 'ù' | 'ü' => Some('u'),
        'ñ' => Some('n'),
        other if other.is_alphanumeric() => Some(other),
        _ => None,
    }).collect()
}

fn refinery_context_detected(text: &str) -> bool {
    let normalized = refinery_context_normalize(text);

    // Only real UI headings can activate refinery capture. Do not use the
    // synthetic [FASE:...] labels added by the detailed OCR pipeline: those
    // labels describe the selected parser phase and are not screen evidence.
    let has_refinery_heading = normalized.contains("sistemaderefineria")
        || normalized.contains("centroderefinamiento")
        || normalized.contains("refinementcentre")
        || normalized.contains("refinementcenter");
    if has_refinery_heading {
        return true;
    }

    // The confirmed queue layout is independently identifiable by its
    // produced-materials heading, remaining-time label and processing state.
    let has_queue_heading = normalized.contains("materialesproducidos")
        || normalized.contains("producedmaterials")
        || normalized.contains("materialsproduced");
    let has_remaining_timer = normalized.contains("tiemporestante")
        || normalized.contains("timeremaining")
        || normalized.contains("remainingtime");
    let has_processing_state = normalized.contains("procesando")
        || normalized.contains("processing");

    has_queue_heading && has_remaining_timer && has_processing_state
}

#[cfg(target_os = "windows")]
fn capture_refinery_probe(_config: &RefineryOcrConfig) -> Result<String, String> {
    use windows::Media::Ocr::OcrEngine;
    use windows_capture::settings::{ColorFormat, CursorCaptureSettings, DirtyRegionSettings, DrawBorderSettings, MinimumUpdateIntervalSettings, SecondaryWindowSettings, Settings};

    let window = find_star_citizen_window()?;
    let output = Arc::new(Mutex::new(OcrCaptureBuffer::default()));
    let settings = Settings::new(window, CursorCaptureSettings::WithoutCursor, DrawBorderSettings::WithoutBorder, SecondaryWindowSettings::Exclude, MinimumUpdateIntervalSettings::Default, DirtyRegionSettings::Default, ColorFormat::Rgba8, Arc::clone(&output));
    use windows_capture::capture::GraphicsCaptureApiHandler;
    let control = OcrWindowCapture::start_free_threaded(settings)
        .map_err(|error| format!("No se pudo iniciar la detección de refinería: {error}"))?;

    // Use several full-resolution frames. The previous probe reduced the
    // 4K game window to 1280x720 and inspected only its first frame, which
    // could lose the small refinery headings that detailed OCR can read.
    let deadline = Instant::now() + Duration::from_millis(1100);
    let frames = loop {
        let mut state = output.lock().map_err(|_| "No se pudieron leer los fotogramas de detección")?;
        if state.frames.len() >= 3 || Instant::now() >= deadline {
            let frames = std::mem::take(&mut state.frames);
            drop(state);
            break frames;
        }
        drop(state);
        thread::sleep(Duration::from_millis(20));
    };
    let _ = control.stop();
    if frames.is_empty() {
        return Err("Star Citizen no entregó un fotograma para detectar la interfaz.".into());
    }

    let engine = OcrEngine::TryCreateFromUserProfileLanguages()
        .map_err(|error| format!("No se pudo iniciar Windows OCR: {error}"))?;
    let mut recognized_frames: Vec<Vec<(f32, f32, String)>> = Vec::new();
    for (width, height, pixels) in frames {
        let Some(rgba) = image::RgbaImage::from_raw(width, height, pixels) else { continue; };
        let original = image::DynamicImage::ImageRgba8(rgba);
        match recognize_refinery_image_rows(&original, &engine) {
            Ok(rows) if !rows.is_empty() => recognized_frames.push(rows),
            _ => {}
        }
    }

    if recognized_frames.is_empty() {
        return Err("Windows OCR no pudo leer los fotogramas de detección.".into());
    }

    Ok(merge_refinery_ocr_frames(&recognized_frames))
}

#[cfg(not(target_os = "windows"))]
fn capture_refinery_probe(_config: &RefineryOcrConfig) -> Result<String, String> {
    Err("La detección OCR nativa está disponible únicamente en Windows.".into())
}

#[cfg(target_os = "windows")]
fn capture_refinery_ocr(_config: &RefineryOcrConfig) -> Result<RefineryOcrCapture, String> {
    use windows::Media::Ocr::OcrEngine;
    use windows_capture::settings::{ColorFormat, CursorCaptureSettings, DirtyRegionSettings, DrawBorderSettings, MinimumUpdateIntervalSettings, SecondaryWindowSettings, Settings};

    let window = find_star_citizen_window()?;
    let output = Arc::new(Mutex::new(OcrCaptureBuffer::default()));
    let settings = Settings::new(window, CursorCaptureSettings::WithoutCursor, DrawBorderSettings::WithoutBorder, SecondaryWindowSettings::Exclude, MinimumUpdateIntervalSettings::Default, DirtyRegionSettings::Default, ColorFormat::Rgba8, Arc::clone(&output));
    use windows_capture::capture::GraphicsCaptureApiHandler;
    let control = OcrWindowCapture::start_free_threaded(settings).map_err(|e| format!("No se pudo iniciar la captura de Star Citizen: {e}"))?;
    let deadline = Instant::now() + Duration::from_secs(3);
    let captured_frames = loop {
        let mut state = output.lock().map_err(|_| "No se pudo leer los fotogramas OCR")?;
        if state.frames.len() >= 5 || Instant::now() >= deadline {
            let frames = std::mem::take(&mut state.frames);
            drop(state);
            if frames.is_empty() {
                let _ = control.stop();
                return Err("Star Citizen no entregó ningún fotograma OCR. Comprueba que la ventana esté visible.".into());
            }
            break frames;
        }
        drop(state);
        thread::sleep(Duration::from_millis(20));
    };
    let _ = control.stop();

    let frames_captured = captured_frames.len();
    let (preview_width, preview_height, preview_pixels) = captured_frames.first().cloned()
        .ok_or_else(|| "La captura terminó sin entregar fotogramas.".to_string())?;
    let preview_rgba = image::RgbaImage::from_raw(preview_width, preview_height, preview_pixels)
        .ok_or_else(|| "El fotograma capturado tiene dimensiones no válidas.".to_string())?;
    let preview_image = image::DynamicImage::ImageRgba8(preview_rgba).thumbnail(1280, 720);
    let mut preview_bytes = Vec::new();
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut preview_bytes, 72)
        .encode_image(&preview_image)
        .map_err(|error| format!("No se pudo preparar la vista previa de la captura: {error}"))?;
    let image_data_url = format!("data:image/jpeg;base64,{}", encode_base64(&preview_bytes));

    let engine = OcrEngine::TryCreateFromUserProfileLanguages()
        .map_err(|e| format!("No se pudo iniciar Windows OCR: {e}"))?;
    let mut recognized_frames: Vec<Vec<(f32, f32, String)>> = Vec::new();
    for (width, height, pixels) in captured_frames {
        let Some(rgba) = image::RgbaImage::from_raw(width, height, pixels) else { continue; };
        let original = image::DynamicImage::ImageRgba8(rgba);
        let scale = if width.max(height).saturating_mul(2) <= 9000 { 2 } else { 1 };
        let enhanced = if scale == 2 {
            original.resize(width.saturating_mul(2), height.saturating_mul(2), image::imageops::FilterType::Lanczos3)
                .grayscale().adjust_contrast(28.0)
        } else {
            original.clone().grayscale().adjust_contrast(28.0)
        };
        // First classify the live screen from a full-frame OCR pass. The
        // reference images only define normalized regions; runtime always
        // captures the actual Star Citizen window and applies the matching
        // profile to that live frame.
        let original_rows = recognize_refinery_image_rows(&original, &engine);
        let original_text = match original_rows {
            Ok(rows) => rows.iter().map(|(_, _, line)| line.as_str()).collect::<Vec<_>>().join("\n"),
            Err(_) => continue,
        };
        let normalized_context = refinery_context_normalize(&original_text);
        // The configuration/quote screen also contains the static
        // "PROCESANDO" section and "ORDEN DE 0". Only a real remaining-time
        // label distinguishes the confirmed queue phase.
        let confirmed_phase = (normalized_context.contains("procesando")
            || normalized_context.contains("processing"))
            && (normalized_context.contains("tiemporestante")
                || normalized_context.contains("timeremaining"));
        let phase_regions = if confirmed_phase { &_config.confirmed_regions } else { &_config.regions };
        let selected_image = if scale == 2 { &enhanced } else { &original };
        let selected_rows = recognize_refinery_image_positioned(selected_image, &engine, phase_regions);
        let mut selected_rows = match selected_rows {
            Ok(rows) if !rows.is_empty() => rows,
            _ if phase_regions.is_empty() => match recognize_refinery_image_rows(&original, &engine) {
                Ok(rows) if !rows.is_empty() => rows,
                _ => continue,
            },
            _ => continue,
        };
        // Region profiles focus OCR but must not hide fields that are outside
        // a saved crop (quote price, timer, queue rows). Add the full-frame
        // rows as a safety net; normalized coordinates let frame voting merge
        // overlapping region/full-frame readings without losing table layout.
        if !phase_regions.is_empty() {
            if let Ok(rows) = recognize_refinery_image_rows(&original, &engine) {
                selected_rows.extend(rows);
            }
        }
        // Keep real screen coordinates through multi-frame voting. The old
        // text->line-index conversion discarded the geometry and made the
        // five-frame vote compare artificial positions rather than pixels.
        let phase_label = if confirmed_phase { "[FASE:COLA_CONFIRMADA]" } else { "[FASE:CONFIGURACION]" };
        selected_rows.push((-50.0, 0.0, phase_label.to_string()));
        recognized_frames.push(selected_rows);
    }
    if recognized_frames.is_empty() {
        return Err("Windows OCR no pudo reconocer ninguno de los fotogramas capturados.".into());
    }
    let merged = merge_refinery_ocr_frames(&recognized_frames);
    if merged.trim().is_empty() {
        return Err("Windows OCR no encontró texto legible en los fotogramas capturados.".into());
    }
    Ok(RefineryOcrCapture {
        text: merged,
        image_data_url,
        frames_captured,
        frames_recognized: recognized_frames.len(),
        width: preview_width,
        height: preview_height,
        captured_at: Utc::now().to_rfc3339(),
    })
}
#[cfg(not(target_os = "windows"))]
fn capture_refinery_ocr(_config: &RefineryOcrConfig) -> Result<RefineryOcrCapture, String> {
    Err("La lectura OCR nativa está disponible únicamente en Windows.".into())
}

fn refinery_ocr_loop(app: AppHandle, running: Arc<AtomicBool>, config: Arc<Mutex<RefineryOcrConfig>>) {
    let mut last_text = String::new();
    let mut last_error = String::new();
    let mut context_active = false;
    let mut missed_context_checks = 0u8;
    let mut last_status = String::new();

    while running.load(Ordering::SeqCst) {
        let current = config.lock().map(|value| value.clone()).unwrap_or_default();
        if !current.enabled {
            context_active = false;
            missed_context_checks = 0;
            last_text.clear();
            last_error.clear();
            last_status = "Detección automática de refinería desactivada".into();
            let _ = app.emit("refinery-ocr-status", &last_status);
            thread::sleep(Duration::from_millis(current.interval_ms.clamp(1000, 15000)));
            continue;
        }

        // Outside a refinery UI, perform only a single low-resolution context probe.
        // Do not publish screenshots or run the multi-frame OCR pipeline for normal gameplay.
        if !context_active {
            match capture_refinery_probe(&current) {
                Ok(probe_text) if refinery_context_detected(&probe_text) => {
                    context_active = true;
                    missed_context_checks = 0;
                    last_status = "Interfaz de refinería detectada · iniciando lectura detallada".into();
                }
                Ok(_) => {
                    last_error.clear();
                    last_status = "En espera · jugando normalmente, sin OCR detallado".into();
                    let _ = app.emit("refinery-ocr-status", &last_status);
                    thread::sleep(Duration::from_millis(current.interval_ms.clamp(3000, 15000)));
                    continue;
                }
                Err(error) => {
                    if error != last_error {
                        last_error = error.clone();
                        last_status = error;
                        let _ = app.emit("refinery-ocr-status", &last_status);
                    }
                    thread::sleep(Duration::from_millis(current.interval_ms.clamp(3000, 15000)));
                    continue;
                }
            }
        }

        match capture_refinery_ocr(&current) {
            Ok(capture) if refinery_context_detected(&capture.text) => {
                last_error.clear();
                missed_context_checks = 0;
                let text = capture.text.clone();
                let _ = app.emit("refinery-ocr-capture", &capture);
                if text != last_text {
                    last_text = text.clone();
                    let _ = app.emit("refinery-ocr-text", text);
                }
                last_status = format!(
                    "Refinería detectada · OCR activo · {}/{} fotogramas · {}×{} · {}",
                    capture.frames_recognized, capture.frames_captured,
                    capture.width, capture.height, capture.captured_at
                );
                let _ = app.emit("refinery-ocr-status", &last_status);
            }
            Ok(_) => {
                missed_context_checks = missed_context_checks.saturating_add(1);
                if missed_context_checks >= 2 {
                    context_active = false;
                    missed_context_checks = 0;
                    last_text.clear();
                    last_status = "Interfaz de refinería cerrada · detección en espera".into();
                    let _ = app.emit("refinery-ocr-status", &last_status);
                } else {
                    last_status = "Comprobando salida de la interfaz de refinería…".into();
                    let _ = app.emit("refinery-ocr-status", &last_status);
                }
            }
            Err(error) => {
                if error != last_error {
                    last_error = error.clone();
                    last_status = error;
                    let _ = app.emit("refinery-ocr-status", &last_status);
                }
            }
        }
        thread::sleep(Duration::from_millis(current.interval_ms.clamp(2500, 15000)));
    }
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PpOcrCaptureResult {
    text: String,
    image_data_url: String,
    diagnostics: String,
    captured_at: String,
}

#[cfg(target_os = "windows")]
fn capture_pp_ocr_image() -> Result<(Vec<u8>, u32, u32), String> {
    use windows_capture::settings::{ColorFormat, CursorCaptureSettings, DirtyRegionSettings, DrawBorderSettings, MinimumUpdateIntervalSettings, SecondaryWindowSettings, Settings};
    use windows_capture::capture::GraphicsCaptureApiHandler;
    let window = find_star_citizen_window()?;
    let output = Arc::new(Mutex::new(OcrCaptureBuffer::default()));
    let settings = Settings::new(window, CursorCaptureSettings::WithoutCursor, DrawBorderSettings::WithoutBorder, SecondaryWindowSettings::Exclude, MinimumUpdateIntervalSettings::Default, DirtyRegionSettings::Default, ColorFormat::Rgba8, Arc::clone(&output));
    let control = OcrWindowCapture::start_free_threaded(settings).map_err(|e| format!("No se pudo iniciar la captura independiente: {e}"))?;
    let deadline = Instant::now() + Duration::from_secs(4);
    let frame = loop {
        let mut state = output.lock().map_err(|_| "No se pudo leer la captura independiente")?;
        if !state.frames.is_empty() || Instant::now() >= deadline {
            let frame = state.frames.first().cloned();
            drop(state);
            let _ = control.stop();
            break frame;
        }
        drop(state);
        thread::sleep(Duration::from_millis(25));
    }.ok_or_else(|| "Star Citizen no entregó una imagen. Comprueba que su ventana esté visible.".to_string())?;
    let (width, height, pixels) = frame;
    let rgba = image::RgbaImage::from_raw(width, height, pixels).ok_or_else(|| "La imagen capturada tiene dimensiones no válidas.".to_string())?;
    let preview = image::DynamicImage::ImageRgba8(rgba).thumbnail(1600, 900);
    let mut bytes = Vec::new();
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut bytes, 82).encode_image(&preview).map_err(|e| format!("No se pudo codificar la captura: {e}"))?;
    Ok((bytes, width, height))
}

#[cfg(not(target_os = "windows"))]
fn capture_pp_ocr_image() -> Result<(Vec<u8>, u32, u32), String> {
    Err("PP-OCRv6 Small solo está disponible en Windows.".into())
}

#[tauri::command]
fn capture_pp_ocr_now(app: AppHandle) -> Result<PpOcrCaptureResult, String> {
    #[cfg(not(target_os = "windows"))]
    { let _ = app; return Err("PP-OCRv6 Small solo está disponible en Windows.".into()); }
    #[cfg(target_os = "windows")]
    {
        use rapidocr_core::{config::RapidOcrConfig, model::ensure_ppocrv6_small_models, RapidOcr};
        let (image_bytes, width, height) = capture_pp_ocr_image()?;
        let image_data_url = format!("data:image/jpeg;base64,{}", encode_base64(&image_bytes));
        let data_dir = app.path().app_data_dir().map_err(|e| format!("No se pudo localizar AppData: {e}"))?;
        let model_dir = data_dir.join("models").join("ppocrv6-small");
        std::fs::create_dir_all(&model_dir).map_err(|e| format!("No se pudo crear la carpeta del modelo: {e}"))?;
        let cache_dir = ensure_ppocrv6_small_models(&model_dir).map_err(|e| format!("No se pudieron preparar los modelos PP-OCRv6 Small: {e}"))?;
        let image_path = data_dir.join(format!("ppocr-capture-{}.jpg", Utc::now().timestamp_millis()));
        std::fs::write(&image_path, &image_bytes).map_err(|e| format!("No se pudo guardar temporalmente la captura: {e}"))?;
        let result = (|| {
            let config = RapidOcrConfig::ppocr_v6_small(&cache_dir);
            let mut engine = RapidOcr::from_config(config).map_err(|e| format!("No se pudo iniciar ONNX Runtime / PP-OCRv6 Small: {e}"))?;
            let output = engine.run_path(&image_path).map_err(|e| format!("PP-OCRv6 Small no pudo procesar la captura: {e}"))?;
            let lines = output.lines.into_iter().map(|line| format!("{:.3}  {}", line.score, line.text)).collect::<Vec<_>>();
            if lines.is_empty() { return Err("PP-OCRv6 Small no detectó texto en la ventana capturada.".to_string()); }
            let text = lines.iter().map(|line| line.split_once("  ").map(|(_, value)| value).unwrap_or(line)).collect::<Vec<_>>().join("\n");
            let diagnostics = format!("Motor: PP-OCRv6 Small · ONNX Runtime CPU\nImagen: {}×{}\nLíneas reconocidas: {}\nConfianza por línea (valor antes del texto).", width, height, lines.len());
            Ok(PpOcrCaptureResult { text, image_data_url, diagnostics, captured_at: Utc::now().to_rfc3339() })
        })();
        let _ = std::fs::remove_file(&image_path);
        result
    }
}
#[tauri::command]
fn analyze_pp_ocr_image(app: AppHandle, image_bytes: Vec<u8>, file_name: String) -> Result<PpOcrCaptureResult, String> {
    #[cfg(not(target_os = "windows"))]
    { let _ = (app, image_bytes, file_name); return Err("PP-OCRv6 Small solo está disponible en Windows.".into()); }
    #[cfg(target_os = "windows")]
    {
        use rapidocr_core::{config::RapidOcrConfig, model::ensure_ppocrv6_small_models, RapidOcr};
        if image_bytes.is_empty() || image_bytes.len() > 25 * 1024 * 1024 {
            return Err("La imagen está vacía o supera el límite de 25 MB.".into());
        }
        let decoded = image::load_from_memory(&image_bytes).map_err(|e| format!("No se pudo abrir la imagen seleccionada: {e}"))?;
        let (width, height) = (decoded.width(), decoded.height());
        if width == 0 || height == 0 || width > 12000 || height > 12000 {
            return Err("La imagen tiene dimensiones no válidas o demasiado grandes.".into());
        }
        let mut jpeg = Vec::new();
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpeg, 88).encode_image(&decoded).map_err(|e| format!("No se pudo preparar la imagen: {e}"))?;
        let image_data_url = format!("data:image/jpeg;base64,{}", encode_base64(&jpeg));
        let data_dir = app.path().app_data_dir().map_err(|e| format!("No se pudo localizar AppData: {e}"))?;
        let model_dir = data_dir.join("models").join("ppocrv6-small");
        std::fs::create_dir_all(&model_dir).map_err(|e| format!("No se pudo crear la carpeta del modelo: {e}"))?;
        let cache_dir = ensure_ppocrv6_small_models(&model_dir).map_err(|e| format!("No se pudieron preparar los modelos PP-OCRv6 Small: {e}"))?;
        let image_path = data_dir.join(format!("ppocr-upload-{}.jpg", Utc::now().timestamp_millis()));
        std::fs::write(&image_path, &jpeg).map_err(|e| format!("No se pudo guardar temporalmente la imagen: {e}"))?;
        let result = (|| {
            let config = RapidOcrConfig::ppocr_v6_small(&cache_dir);
            let mut engine = RapidOcr::from_config(config).map_err(|e| format!("No se pudo iniciar ONNX Runtime / PP-OCRv6 Small: {e}"))?;
            let output = engine.run_path(&image_path).map_err(|e| format!("PP-OCRv6 Small no pudo procesar la imagen: {e}"))?;
            let lines = output.lines.into_iter().map(|line| line.text).collect::<Vec<_>>();
            if lines.is_empty() { return Err("PP-OCRv6 Small no detectó texto en la imagen seleccionada.".to_string()); }
            let text = lines.join("\n");
            let diagnostics = format!("Motor: PP-OCRv6 Small · ONNX Runtime CPU\nArchivo: {}\nImagen: {}×{}\nLíneas reconocidas: {}", file_name, width, height, lines.len());
            Ok(PpOcrCaptureResult { text, image_data_url, diagnostics, captured_at: Utc::now().to_rfc3339() })
        })();
        let _ = std::fs::remove_file(&image_path);
        result
    }
}
#[tauri::command]
fn get_refinery_ocr_config(state: State<'_, RefineryOcrState>) -> RefineryOcrConfig {
    state.config.lock().map(|config| config.clone()).unwrap_or_default()
}

#[tauri::command]
fn test_refinery_ocr(config: RefineryOcrConfig) -> Result<RefineryOcrCapture, String> {
    capture_refinery_ocr(&config)
}

#[tauri::command]
fn capture_refinery_ocr_now(
    config: RefineryOcrConfig,
    app: AppHandle,
) -> Result<RefineryOcrCapture, String> {
    let capture = capture_refinery_ocr(&config)?;
    app.emit("refinery-ocr-capture", &capture)
        .map_err(|error| format!("La captura se realizó, pero no se pudo mostrar en Ajustes: {error}"))?;
    app.emit("refinery-ocr-text", capture.text.clone())
        .map_err(|error| format!("El OCR terminó, pero no se pudo iniciar la validación: {error}"))?;
    Ok(capture)
}

#[cfg(target_os = "windows")]
#[tauri::command]
fn recognize_refinery_image_file(path: String, regions: Vec<RefineryOcrRegion>) -> Result<String, String> {
    let image_path = std::path::PathBuf::from(path.trim());
    if !image_path.is_file() {
        return Err("No se encontró el archivo de imagen seleccionado.".into());
    }
    let extension = image_path.extension().and_then(|value| value.to_str()).unwrap_or("").to_ascii_lowercase();
    if !["png", "jpg", "jpeg"].contains(&extension.as_str()) {
        return Err("Formato no compatible. Selecciona una imagen PNG o JPG.".into());
    }
    let metadata = std::fs::metadata(&image_path).map_err(|error| error.to_string())?;
    if metadata.len() > 25 * 1024 * 1024 {
        return Err("La imagen supera el límite de 25 MB.".into());
    }
    let image = image::open(&image_path).map_err(|error| format!("No se pudo abrir la imagen: {error}"))?;
    if image.width() < 100 || image.height() < 100 || image.width() > 12000 || image.height() > 12000 {
        return Err("Las dimensiones de la imagen no son válidas (mínimo 100 px y máximo 12000 px por lado).".into());
    }
    let engine = windows::Media::Ocr::OcrEngine::TryCreateFromUserProfileLanguages()
        .map_err(|error| format!("No se pudo iniciar Windows OCR: {error}"))?;
    let original_text = recognize_refinery_image(&image, &engine, &regions)?;
    let enlarged = image.resize(
        image.width().saturating_mul(2),
        image.height().saturating_mul(2),
        image::imageops::FilterType::Lanczos3,
    ).grayscale().adjust_contrast(28.0);
    let enlarged_text = recognize_refinery_image(&enlarged, &engine, &regions)?;
    let original_score = refinery_ocr_quality(&original_text);
    let enlarged_score = refinery_ocr_quality(&enlarged_text);
    Ok(if enlarged_score > original_score { enlarged_text } else { original_text })
}

#[cfg(not(target_os = "windows"))]
#[tauri::command]
fn recognize_refinery_image_file(_path: String, _regions: Vec<RefineryOcrRegion>) -> Result<String, String> {
    Err("El reconocimiento OCR de imágenes está disponible únicamente en Windows.".into())
}

#[tauri::command]
fn save_refinery_ocr_config(
    config: RefineryOcrConfig,
    app: AppHandle,
    state: State<'_, RefineryOcrState>,
) -> Result<RefineryOcrConfig, String> {
    if config.interval_ms < 1000 || config.interval_ms > 15000 {
        return Err("El intervalo debe estar entre 1000 y 15000 milisegundos.".into());
    }
    let saved = config;
    let config_dir = app.path().app_config_dir().map_err(|error| error.to_string())?;
    std::fs::create_dir_all(&config_dir).map_err(|error| error.to_string())?;
    let path = config_dir.join("refinery-ocr.json");
    std::fs::write(&path, serde_json::to_vec_pretty(&saved).map_err(|error| error.to_string())?)
        .map_err(|error| format!("No se pudo guardar la configuración OCR: {error}"))?;
    *state.config.lock().map_err(|_| "No se pudo actualizar la configuración OCR.")? = saved.clone();
    Ok(saved)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct StarCitizenStatus { running: bool, window_title: Option<String>, executable_path: String }

#[tauri::command]
fn get_star_citizen_status() -> StarCitizenStatus {
    #[cfg(target_os = "windows")]
    {
        match find_star_citizen_window() {
            Ok(window) => StarCitizenStatus { running: true, window_title: window.title().ok(), executable_path: String::new() },
            Err(error) if error.starts_with("VENTANA_NO_CAPTURABLE:") => StarCitizenStatus { running: true, window_title: Some(error), executable_path: String::new() },
            Err(_) => StarCitizenStatus { running: false, window_title: None, executable_path: String::new() },
        }
    }
    #[cfg(not(target_os = "windows"))]
    { StarCitizenStatus { running: false, window_title: None, executable_path: String::new() } }
}

struct CompanionListenerState { running: Arc<AtomicBool> }

struct MonitorState {
    running: Arc<AtomicBool>,
    path: Arc<Mutex<PathBuf>>,
}

#[derive(Clone, Serialize)]
struct LogLine {
    line: String,
    line_number: u64,
}

#[derive(Clone, Serialize)]
struct MonitorStatus {
    running: bool,
    watching: bool,
    path: String,
}

fn game_log_timestamp(line: &str) -> Option<DateTime<Utc>> {
    let timestamp = line.split_once('<')?.1.split_once('>')?.0.trim();
    DateTime::parse_from_rfc3339(timestamp)
        .ok()
        .map(|value| value.with_timezone(&Utc))
}

fn is_commerce_line(line: &str) -> bool {
    line.contains("SendCommodityBuyRequest") || line.contains("SendCommoditySellRequest")
}

fn read_commerce_from_file(
    path: &std::path::Path,
) -> Result<(Vec<(DateTime<Utc>, LogLine)>, Option<DateTime<Utc>>), String> {
    let file = File::open(path)
        .map_err(|error| format!("No se pudo abrir {}: {error}", path.display()))?;
    let reader = BufReader::new(file);
    let mut candidates = Vec::new();
    let mut latest_timestamp: Option<DateTime<Utc>> = None;

    for (index, line) in reader.split(b'\n').enumerate() {
        let bytes = line.map_err(|error| format!("Error leyendo {}: {error}", path.display()))?;
        let clean = String::from_utf8_lossy(&bytes).trim_end_matches('\r').to_string();
        if clean.is_empty() { continue; }
        let timestamp = game_log_timestamp(&clean);
        if let Some(value) = timestamp {
            latest_timestamp = Some(latest_timestamp.map_or(value, |current| current.max(value)));
        }
        if is_commerce_line(&clean) {
            if let Some(timestamp) = timestamp {
                candidates.push((timestamp, LogLine { line: clean, line_number: (index + 1) as u64 }));
            }
        }
    }
    Ok((candidates, latest_timestamp))
}

fn read_recent_commerce(path: &PathBuf) -> Result<Vec<LogLine>, String> {
    let mut files = Vec::new();
    if path.is_file() { files.push(path.clone()); }

    // Previous Star Citizen sessions are stored beside Game.log in LIVE/logbackups.
    if let Some(parent) = path.parent() {
        let backups = parent.join("logbackups");
        if backups.is_dir() {
            if let Ok(entries) = std::fs::read_dir(&backups) {
                for entry in entries.flatten() {
                    let backup_path = entry.path();
                    if !backup_path.is_file() { continue; }
                    let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
                    if name.starts_with("game ") || name.starts_with("game_") || name.starts_with("game-") {
                        files.push(backup_path);
                    }
                }
            }
        }
    }

    if files.is_empty() {
        return Err(format!("No se encontró Game.log ni copias en {}\\logbackups.", path.parent().unwrap_or(path).display()));
    }

    let mut all_events: Vec<(DateTime<Utc>, LogLine)> = Vec::new();
    let mut newest_timestamp: Option<DateTime<Utc>> = None;
    for file_path in files {
        if let Ok((mut events, latest)) = read_commerce_from_file(&file_path) {
            all_events.append(&mut events);
            if let Some(value) = latest {
                newest_timestamp = Some(newest_timestamp.map_or(value, |current| current.max(value)));
            }
        }
    }

    let Some(latest_timestamp) = newest_timestamp else { return Ok(Vec::new()); };
    let cutoff = Utc::now() - ChronoDuration::hours(RECOVERY_HOURS);
    all_events.sort_by_key(|(timestamp, event)| (*timestamp, event.line_number));
    let mut seen = std::collections::HashSet::new();
    Ok(all_events.into_iter()
        .filter(|(timestamp, event)| *timestamp >= cutoff && seen.insert((timestamp.to_rfc3339(), event.line.clone())))
        .map(|(_, event)| event)
        .collect())
}

fn count_log_lines(path: &PathBuf) -> u64 {
    File::open(path)
        .ok()
        .map(|file| BufReader::new(file).split(b'\n').count() as u64)
        .unwrap_or(0)
}

fn monitor_loop(app: tauri::AppHandle, running: Arc<AtomicBool>, path: Arc<Mutex<PathBuf>>, location: Arc<Mutex<Option<CachedLocation>>>) {
    let (mut offset, mut line_number) = (0u64, 0u64);
    let mut active_path: Option<PathBuf> = None;
    let mut was_available = false;
    let mut pending_line: Vec<u8> = Vec::new();
    let mut pending_transactions: Vec<(Instant, LogLine, &'static str, bool, Option<i64>)> = Vec::new();

    while running.load(Ordering::SeqCst) {
        let current_path = match path.lock() {
            Ok(value) => value.clone(),
            Err(_) => {
                thread::sleep(Duration::from_secs(2));
                continue;
            }
        };

        if active_path.as_ref() != Some(&current_path) {
            active_path = Some(current_path.clone());
            offset = 0;
            line_number = 0;
            was_available = false;
            pending_line.clear();
        }

        match File::open(&current_path) {
            Ok(mut file) => {
                let length = file.metadata().map(|metadata| metadata.len()).unwrap_or(0);
                if !was_available {
                    offset = length;
                    line_number = count_log_lines(&current_path);
                    pending_line.clear();
                    was_available = true;
                    let _ = app.emit(
                        "game-log-status",
                        "Game.log detectado; recuperando los últimos 7 días desde los registros de sesión.",
                    );
                    if let Ok(recovered) = read_recent_commerce(&current_path) {
                        for entry in recovered {
                            let _ = app.emit("game-log-line", entry);
                        }
                    }
                } else {
                    if length < offset {
                        offset = 0;
                        line_number = 0;
                        pending_line.clear();
                        let _ = app.emit(
                            "game-log-status",
                            "Game.log reiniciado; seguimiento reanudado.",
                        );
                    }

                    if file.seek(SeekFrom::Start(offset)).is_ok() {
                        let mut reader = BufReader::new(file);
                        let mut buffer: Vec<u8> = Vec::new();
                        loop {
                            buffer.clear();
                            match reader.read_until(b'\n', &mut buffer) {
                                Ok(0) => break,
                                Ok(bytes) => {
                                    offset += bytes as u64;
                                    if buffer.ends_with(b"\n") {
                                        line_number += 1;
                                        pending_line.extend_from_slice(&buffer);
                                        while matches!(pending_line.last(), Some(b'\n' | b'\r')) {
                                            pending_line.pop();
                                        }
                                        let clean = String::from_utf8_lossy(&pending_line).into_owned();
                                        pending_line.clear();
                                        if !clean.is_empty() {
                                            let log_line = LogLine { line: clean, line_number };
                                            let _ = app.emit("game-log-line", log_line.clone());
                                            if let Some(kind) = failed_commerce_kind(&log_line.line) {
                                                if let Some(pending) = pending_transactions.iter_mut().rev().find(|(started, _, pending_kind, failed, _)| {
                                                    *pending_kind == kind && !*failed && started.elapsed() <= Duration::from_secs(8)
                                                }) { pending.3 = true; }
                                            }
                                            if let Some(kind) = commerce_kind(&log_line.line) {
                                                pending_transactions.push((Instant::now(), log_line.clone(), kind, false, current_balance(&location)));
                                            }
                                        }
                                    } else {
                                        pending_line.extend_from_slice(&buffer);
                                    }
                                }
                                Err(error) => {
                                    let _ = app.emit("game-log-error", error.to_string());
                                    break;
                                }
                            }
                        }
                    }
                }
            }
            Err(_) => {
                if was_available {
                    let _ = app.emit(
                        "game-log-status",
                        "Game.log no disponible; esperando a Star Citizen.",
                    );
                }
                was_available = false;
                pending_line.clear();
            }
        }
        let mut index = 0;
        while index < pending_transactions.len() {
            if pending_transactions[index].0.elapsed() >= Duration::from_secs(4) {
                let (_, event, kind, failed, balance_before) = pending_transactions.remove(index);
                let confirmed = balance_confirms_trade(
                    balance_before,
                    current_balance(&location),
                    commerce_amount(&event.line, kind),
                    kind,
                );
                if !failed && confirmed {
                    let verified = VerifiedCommerce {
                        line: event.line,
                        line_number: event.line_number,
                        location: current_location(&location),
                    };
                    let _ = app.emit("game-log-commerce-verified", verified);
                }
            } else { index += 1; }
        }
        thread::sleep(Duration::from_millis(1000));
    }
}

#[tauri::command]
fn get_recent_commerce_events(state: State<'_, MonitorState>) -> Result<Vec<LogLine>, String> {
    let path = state
        .path
        .lock()
        .map_err(|_| "No se pudo consultar la ruta del monitor.")?
        .clone();
    read_recent_commerce(&path)
}

#[tauri::command]
fn set_log_path(
    path: String,
    app: tauri::AppHandle,
    state: State<'_, MonitorState>,
) -> Result<MonitorStatus, String> {
    let value = path.trim();
    if value.is_empty() {
        return Err("Indica la ruta de Game.log.".into());
    }
    let path_buf = PathBuf::from(value);
    if !path_buf.is_file() {
        return Err("No se encuentra el archivo indicado. Comprueba la ruta de Game.log.".into());
    }
    let config_dir = app.path().app_config_dir().map_err(|error| error.to_string())?;
    std::fs::create_dir_all(&config_dir).map_err(|error| error.to_string())?;
    std::fs::write(config_dir.join("game-log-path.txt"), value)
        .map_err(|error| error.to_string())?;
    *state.path.lock().map_err(|_| "No se pudo actualizar la ruta del monitor.")? =
        path_buf.clone();
    Ok(MonitorStatus {
        running: true,
        watching: path_buf.is_file(),
        path: path_buf.to_string_lossy().to_string(),
    })
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct GameMetadata {
    game_version: Option<String>,
    username: Option<String>,
}

#[tauri::command]
fn get_game_metadata(state: State<'_, MonitorState>) -> Result<GameMetadata, String> {
    let path = state.path.lock().map_err(|_| "No se pudo consultar la ruta del monitor.")?.clone();
    if !path.is_file() {
        return Ok(GameMetadata { game_version: None, username: None });
    }
    let file = File::open(path).map_err(|error| error.to_string())?;
    let reader = BufReader::new(file);
    let mut game_version = None;
    let mut username = None;
    for line in reader.lines() {
        let line = line.unwrap_or_default();
        if game_version.is_none() {
            if let Some((_, value)) = line.split_once("FileVersion:") {
                let value = value.trim();
                if !value.is_empty() {
                    game_version = Some(value.to_string());
                }
            }
        }
        if let Some(value) = line.split("name[").nth(1).and_then(|part| part.split(']').next()) {
            if line.contains("Authentication {success}") || line.contains("HubAuth success") {
                username = Some(value.to_string());
            }
        }
        if game_version.is_some() && username.is_some() { break; }
    }
    Ok(GameMetadata { game_version, username })
}

#[tauri::command]
fn get_monitor_status(state: State<'_, MonitorState>) -> Result<MonitorStatus, String> {
    let path = state
        .path
        .lock()
        .map_err(|_| "No se pudo consultar la ruta del monitor.")?
        .clone();
    Ok(MonitorStatus {
        running: state.running.load(Ordering::SeqCst),
        watching: path.is_file(),
        path: path.to_string_lossy().to_string(),
    })
}

#[tauri::command]
fn get_telemetry_configured() -> bool {
    keyring::Entry::new(CREDENTIAL_SERVICE, CREDENTIAL_USER)
        .ok()
        .and_then(|entry| entry.get_password().ok())
        .map(|value| !value.trim().is_empty())
        .unwrap_or(false)
}

#[tauri::command]
fn set_telemetry_passphrase(passphrase: String) -> Result<(), String> {
    let value = passphrase.trim();
    if value.is_empty() {
        return Err("Introduce la contraseña que muestra Star Citizen.".into());
    }
    if value.len() > 128 || !value.bytes().all(|byte| (0x20..0x7f).contains(&byte)) {
        return Err("La contraseña debe tener hasta 128 caracteres ASCII imprimibles.".into());
    }
    keyring::Entry::new(CREDENTIAL_SERVICE, CREDENTIAL_USER)
        .map_err(|error| error.to_string())?
        .set_password(value)
        .map_err(|error| format!("No se pudo guardar la contraseña de forma segura: {error}"))
}

fn telemetry_loop(app: tauri::AppHandle, location_cache: Arc<Mutex<Option<CachedLocation>>>) {
    let runtime = match tokio::runtime::Builder::new_multi_thread().enable_all().build() {
        Ok(runtime) => runtime,
        Err(error) => {
            let _ = app.emit(
                "telemetry-status",
                format!("No se pudo iniciar la telemetría: {error}"),
            );
            return;
        }
    };

    runtime.block_on(async move {
        use sc_telemetry_client::{stream, Passphrase};
        let mut stored = String::new();
        let mut task: Option<stream::GameTask> = None;
        let mut frames: Option<stream::FrameReceiver> = None;
        let mut last_balance: Option<i64> = None;

        loop {
            let saved = keyring::Entry::new(CREDENTIAL_SERVICE, CREDENTIAL_USER)
                .ok()
                .and_then(|entry| entry.get_password().ok())
                .unwrap_or_default();

            if saved != stored {
                if let Some(old) = task.take() {
                    old.abort();
                }
                frames = None;
                last_balance = None;
                stored = saved.clone();

                if saved.is_empty() {
                    let _ = app.emit("telemetry-status", "Telemetría sin configurar");
                } else {
                    match Passphrase::parse(&saved) {
                        Ok(Some(passphrase)) => {
                            let (senders, receivers) = stream::channels();
                            task = Some(stream::spawn(
                                stream::Dial {
                                    addr: "http://127.0.0.1:2942".into(),
                                    passphrase: Some(passphrase),
                                    after_rejection: false,
                                    fast_until: None,
                                },
                                senders,
                            ));
                            frames = Some(receivers.frames);
                            let _ = app.emit(
                                "telemetry-status",
                                "Contraseña guardada; intentando conectar con Star Citizen…",
                            );
                        }
                        Ok(None) => {}
                        Err(error) => {
                            let _ = app.emit(
                                "telemetry-status",
                                format!("Contraseña no válida: {error}"),
                            );
                        }
                    }
                }
            }

            if let Some(receiver) = frames.as_mut() {
                if receiver.has_changed().unwrap_or(false) {
                    let frame = receiver.borrow_and_update().clone();
                    let state = frame.clone().and_then(|frame| frame.actor).and_then(|actor| actor.state);
                    let balance = state.as_ref().map(|state| state.uec_balance);
                    if state.is_some() {
                        let _ = app.emit("telemetry-status", "Conexión establecida con Star Citizen");
                    } else {
                        let _ = app.emit("telemetry-status", "Esperando conexión con Star Citizen…");
                    }
                    if let Ok(mut cached) = location_cache.lock() {
                        *cached = balance.map(|balance| {
                            let hierarchy = state.as_ref()
                                .and_then(|state| state.location.as_ref())
                                .map(|location| location.hierarchy.iter()
                                    .map(|entry| if entry.display_name.trim().is_empty() { entry.id.clone() } else { entry.display_name.clone() })
                                    .filter(|name| !name.trim().is_empty())
                                    .collect::<Vec<_>>())
                                .filter(|hierarchy| !hierarchy.is_empty());
                            CachedLocation { hierarchy, balance, captured_at: Instant::now() }
                        });
                    }
                    if let Some(value) = balance {
                        if last_balance != Some(value) {
                            last_balance = Some(value);
                            let _ = app.emit("telemetry-balance", value);
                        }
                    }
                }
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
    });
}


const COMPANION_API_BASE: &str = match option_env!("STARLIGHT_CORPORATION_API_URL") {
    Some(value) => value,
    None => "https://starlight-corporation-test-d1.eddiekasatka.workers.dev",
};
const COMPANION_CREDENTIAL_USER: &str = "corporation-device-token";

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct CompanionPairingStart {
    pairing_id: String,
    user_code: String,
    poll_secret: String,
    expires_at: String,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct CompanionPairingPoll {
    status: String,
    device_token: Option<String>,
}

#[derive(serde::Serialize, serde::Deserialize)]
struct CompanionPendingSession {
    id: String,
    activity_type: String,
    created_at: String,
    expires_at: String,
}

#[derive(serde::Deserialize)]
struct CompanionPendingResponse {
    sessions: Vec<CompanionPendingSession>,
}

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct CompanionImportedRecord {
    id: String,
    timestamp: Option<String>,
    kind: String,
    commodity_guid: Option<String>,
    commodity_name: Option<String>,
    scu: Option<f64>,
    amount_uec: Option<f64>,
    location: Option<String>,
    verified: bool,
    game_version: Option<String>,
}

fn companion_credential_entry() -> Result<keyring::Entry, String> {
    keyring::Entry::new(CREDENTIAL_SERVICE, COMPANION_CREDENTIAL_USER)
        .map_err(|error| error.to_string())
}

fn stored_companion_token() -> Option<String> {
    companion_credential_entry().ok().and_then(|entry| entry.get_password().ok())
}

async fn companion_error(response: reqwest::Response) -> String {
    let status = response.status();
    let body = response.text().await.unwrap_or_default();
    if let Ok(value) = serde_json::from_str::<serde_json::Value>(&body) {
        if let Some(message) = value.get("message").and_then(|value| value.as_str()) {
            return message.to_string();
        }
    }
    format!("La API de Starlight Corporation respondió HTTP {status}.")
}

#[tauri::command]
fn get_companion_linked() -> bool {
    stored_companion_token().is_some()
}

#[tauri::command]
async fn start_companion_pairing() -> Result<CompanionPairingStart, String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .build().map_err(|error| error.to_string())?;
    let response = client.post(format!("{COMPANION_API_BASE}/api/companion/pairings"))
        .json(&serde_json::json!({ "deviceLabel": "Starlight App en este equipo" }))
        .send().await.map_err(|error| format!("No se pudo contactar con Starlight Corporation: {error}"))?;
    if !response.status().is_success() { return Err(companion_error(response).await); }
    response.json::<CompanionPairingStart>().await.map_err(|error| format!("Respuesta de vinculación no válida: {error}"))
}

#[tauri::command]
async fn poll_companion_pairing(pairing_id: String, poll_secret: String) -> Result<bool, String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(12))
        .build().map_err(|error| error.to_string())?;
    let response = client.get(format!("{COMPANION_API_BASE}/api/companion/pairings/{pairing_id}"))
        .header("x-pairing-secret", poll_secret)
        .send().await.map_err(|error| format!("No se pudo comprobar la vinculación: {error}"))?;
    if !response.status().is_success() { return Err(companion_error(response).await); }
    let result = response.json::<CompanionPairingPoll>().await.map_err(|error| error.to_string())?;
    if result.status == "LINKED" {
        if let Some(token) = result.device_token {
            companion_credential_entry()?.set_password(&token)
                .map_err(|error| format!("No se pudo guardar la vinculación en el almacén seguro de Windows: {error}"))?;
            return Ok(true);
        }
        return Ok(stored_companion_token().is_some());
    }
    if result.status == "EXPIRED" { return Err("El código ha caducado. Inicia una nueva vinculación.".to_string()); }
    Ok(false)
}

async fn companion_notification_loop(app: AppHandle, running: Arc<AtomicBool>) {
    while running.load(Ordering::SeqCst) {
        let Some(token) = stored_companion_token() else { break; };
        let ws_base = COMPANION_API_BASE.replacen("https://", "wss://", 1).replacen("http://", "ws://", 1);
        let url = format!("{ws_base}/api/companion/notifications/connect");
        let connection = async {
            let mut request = url.into_client_request().map_err(|error| error.to_string())?;
            let auth = HeaderValue::from_str(&format!("Bearer {token}")).map_err(|error| error.to_string())?;
            request.headers_mut().insert(AUTHORIZATION, auth);
            connect_async(request).await.map_err(|error| error.to_string())
        }.await;
        match connection {
            Ok((mut socket, _)) => {
                loop {
                    tokio::select! {
                        _ = tokio::time::sleep(Duration::from_millis(500)) => {
                            if !running.load(Ordering::SeqCst) { break; }
                        }
                        message = socket.next() => {
                            match message {
                                Some(Ok(Message::Text(message))) if message.contains("import_requested") => {
                                    let _ = app.emit("companion-import-requested", ());
                                }
                                Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                                _ => {}
                            }
                        }
                    }
                }
                let _ = socket.close(None).await;
            }
            Err(error) => {
                let _ = app.emit("companion-notification-status", format!("Canal de importación desconectado: {error}"));
            }
        }
        if running.load(Ordering::SeqCst) {
            tokio::time::sleep(Duration::from_secs(5)).await;
        }
    }
    running.store(false, Ordering::SeqCst);
}

#[tauri::command]
fn start_companion_notification_listener(app: AppHandle, state: State<'_, CompanionListenerState>) -> Result<(), String> {
    if stored_companion_token().is_none() { return Err("Starlight App no está vinculada.".to_string()); }
    if state.running.swap(true, Ordering::SeqCst) { return Ok(()); }
    let running = Arc::clone(&state.running);
    thread::spawn(move || {
        let runtime = match tokio::runtime::Builder::new_multi_thread().enable_all().build() {
            Ok(runtime) => runtime,
            Err(error) => { running.store(false, Ordering::SeqCst); let _ = app.emit("companion-notification-status", error.to_string()); return; }
        };
        runtime.block_on(companion_notification_loop(app, running));
    });
    Ok(())
}

#[tauri::command]
fn stop_companion_notification_listener(state: State<'_, CompanionListenerState>) {
    state.running.store(false, Ordering::SeqCst);
}

#[tauri::command]
async fn get_companion_pending_imports() -> Result<Vec<CompanionPendingSession>, String> {
    let token = stored_companion_token().ok_or_else(|| "Starlight App no está vinculada.".to_string())?;
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .build().map_err(|error| error.to_string())?;
    let response = client.get(format!("{COMPANION_API_BASE}/api/companion/import-sessions/pending"))
        .bearer_auth(token)
        .send().await.map_err(|error| format!("No se pudo consultar la API: {error}"))?;
    if !response.status().is_success() { return Err(companion_error(response).await); }
    let result = response.json::<CompanionPendingResponse>().await.map_err(|error| error.to_string())?;
    Ok(result.sessions)
}

#[tauri::command]
async fn complete_companion_import_session(session_id: String, records: Vec<CompanionImportedRecord>) -> Result<(), String> {
    if records.is_empty() || records.len() > 200 { return Err("Selecciona entre 1 y 200 transacciones.".to_string()); }
    let token = stored_companion_token().ok_or_else(|| "Starlight App no está vinculada.".to_string())?;
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .build().map_err(|error| error.to_string())?;
    let response = client.post(format!("{COMPANION_API_BASE}/api/companion/import-sessions/{session_id}/complete"))
        .bearer_auth(&token)
        .json(&serde_json::json!({ "records": records }))
        .send().await.map_err(|error| format!("No se pudieron enviar las transacciones: {error}"))?;
    if !response.status().is_success() { return Err(companion_error(response).await); }
    let deadline = Instant::now() + Duration::from_secs(120);
    loop {
        if Instant::now() >= deadline {
            return Err("La web aún no ha confirmado la importación. No se marcará como importada; puedes volver a intentarlo.".to_string());
        }
        tokio::time::sleep(Duration::from_millis(1500)).await;
        let status_response = client.get(format!("{COMPANION_API_BASE}/api/companion/import-sessions/{session_id}/device-result"))
            .bearer_auth(&token)
            .send().await.map_err(|error| format!("No se pudo comprobar el resultado de la importación: {error}"))?;
        if !status_response.status().is_success() { return Err(companion_error(status_response).await); }
        let result = status_response.json::<serde_json::Value>().await.map_err(|error| error.to_string())?;
        match result.get("status").and_then(|value| value.as_str()).unwrap_or("") {
            "COMPLETED" => return Ok(()),
            "REJECTED" => return Err(result.get("message").and_then(|value| value.as_str()).unwrap_or("La web ha rechazado los datos. Corrige el formulario y vuelve a intentarlo.").to_string()),
            "PENDING" => continue,
            other => return Err(format!("Estado de importación inesperado: {other}")),
        }
    }
}

#[tauri::command]
async fn reject_companion_import_session(session_id: String) -> Result<(), String> {
    let token = stored_companion_token().ok_or_else(|| "Starlight App no está vinculada.".to_string())?;
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .build().map_err(|error| error.to_string())?;
    let response = client.post(format!("{COMPANION_API_BASE}/api/companion/import-sessions/{session_id}/reject"))
        .bearer_auth(token)
        .json(&serde_json::json!({}))
        .send().await.map_err(|error| format!("No se pudo rechazar la solicitud: {error}"))?;
    if !response.status().is_success() { return Err(companion_error(response).await); }
    Ok(())
}

#[tauri::command]
async fn unlink_companion_device() -> Result<(), String> {
    let token = stored_companion_token().ok_or_else(|| "Starlight App no está vinculada.".to_string())?;
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .build().map_err(|error| error.to_string())?;
    let response = client.delete(format!("{COMPANION_API_BASE}/api/companion/device"))
        .bearer_auth(token)
        .send().await.map_err(|error| format!("No se pudo desvincular el dispositivo: {error}"))?;
    if !response.status().is_success() { return Err(companion_error(response).await); }
    companion_credential_entry()?.delete_credential().map_err(|error| error.to_string())?;
    Ok(())
}


fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(CompanionListenerState { running: Arc::new(AtomicBool::new(false)) })
        .manage(RefineryOcrState { config: Arc::new(Mutex::new(RefineryOcrConfig::default())) })
        .manage(MonitorState {
            running: Arc::new(AtomicBool::new(true)),
            path: Arc::new(Mutex::new(PathBuf::from(DEFAULT_LOG_PATH))),
        })
        .setup(|app| {
            let state = app.state::<MonitorState>();
            let running = Arc::clone(&state.running);
            let path = Arc::clone(&state.path);
            if let Ok(config_dir) = app.path().app_config_dir() {
                if let Ok(saved_path) = std::fs::read_to_string(config_dir.join("game-log-path.txt")) {
                    let saved_path = saved_path.trim();
                    if !saved_path.is_empty() {
                        if let Ok(mut current) = state.path.lock() {
                            *current = PathBuf::from(saved_path);
                        }
                    }
                }
            }
            let ocr_state = app.state::<RefineryOcrState>();
            let ocr_config = Arc::clone(&ocr_state.config);
            if let Ok(config_dir) = app.path().app_config_dir() {
                if let Ok(saved) = std::fs::read(config_dir.join("refinery-ocr.json")) {
                    if let Ok(parsed) = serde_json::from_slice::<RefineryOcrConfig>(&saved) {
                        if let Ok(mut current) = ocr_config.lock() {
                            // Resume the user's saved detection preference after restarting the companion.
                            *current = parsed;
                        }
                    }
                }
            }
            let ocr_running = Arc::new(AtomicBool::new(true));
            let ocr_handle = app.handle().clone();
            thread::spawn(move || refinery_ocr_loop(ocr_handle, ocr_running, ocr_config));
            let location_cache: Arc<Mutex<Option<CachedLocation>>> = Arc::new(Mutex::new(None));
            let monitor_location = Arc::clone(&location_cache);
            let handle = app.handle().clone();
            thread::spawn(move || monitor_loop(handle, running, path, monitor_location));
            let handle = app.handle().clone();
            thread::spawn(move || telemetry_loop(handle, location_cache));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            set_log_path,
            get_refinery_ocr_config,
            load_ocr_reference_image,
            get_star_citizen_status,
            test_refinery_ocr,
            capture_refinery_ocr_now,
            capture_pp_ocr_now,
            analyze_pp_ocr_image,
            recognize_refinery_image_file,
            save_refinery_ocr_config,
            get_monitor_status,
            get_recent_commerce_events,
            get_game_metadata,
            set_telemetry_passphrase,
            get_telemetry_configured,
            get_companion_linked,
            start_companion_pairing,
            poll_companion_pairing,
            start_companion_notification_listener,
            stop_companion_notification_listener,
            get_companion_pending_imports,
            complete_companion_import_session,
            reject_companion_import_session,
            unlink_companion_device
        ])
        .run(tauri::generate_context!())
        .expect("error while running Starlight Companion");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_game_log_utc_timestamp() {
        let parsed = game_log_timestamp(
            "<2026-12-26T13:23:09.157Z> [Notice] SendCommodityBuyRequest",
        )
        .expect("timestamp should parse");
        assert_eq!(parsed.to_rfc3339(), "2026-12-26T13:23:09.157+00:00");
    }

    #[test]
    fn identifies_only_commerce_requests() {
        assert!(is_commerce_line("SendCommodityBuyRequest price[100]"));
        assert!(is_commerce_line("SendCommoditySellRequest amount[100]"));
        assert!(!is_commerce_line("some unrelated Game.log line"));
    }

    #[test]
    fn recognizes_failed_buy_and_sell_responses() {
        assert_eq!(failed_commerce_kind("[Error] RmToken_CommodityTransactionResponse result[Failed] type[Buying]"), Some("buy"));
        assert_eq!(failed_commerce_kind("[Error] RmToken_CommodityTransactionResponse result[Failed] type[Selling]"), Some("sell"));
        assert_eq!(failed_commerce_kind("[Notice] RmToken_CommodityTransactionResponse type[Buying]"), None);
    }

    #[test]
    fn only_confirms_trade_when_balance_moves_by_logged_amount() {
        assert!(balance_confirms_trade(Some(100_000), Some(77_919), Some(22_081), "buy"));
        assert!(balance_confirms_trade(Some(77_919), Some(105_135), Some(27_216), "sell"));
        assert!(!balance_confirms_trade(Some(100_000), Some(100_000), Some(22_081), "buy"));
        assert!(!balance_confirms_trade(Some(100_000), Some(90_000), Some(22_081), "buy"));
    }

    #[test]
    fn refinery_context_detector_ignores_normal_gameplay() {
        assert!(!refinery_context_detected("Quantum drive engaged · speed 1200 m/s · target locked"));
        assert!(!refinery_context_detected("Inventory · mission accepted · local chat"));
        assert!(!refinery_context_detected("Materials found: Quantanium, Laranite"));
    }

    #[test]
    fn refinery_context_detector_accepts_real_refinery_headings_and_queue_only() {
        assert!(refinery_context_detected("SISTEMA DE REFINERÍA C47.02"));
        assert!(refinery_context_detected("CENTRO DE REFINAMIENTO · MÓDULO-FD67"));
        assert!(refinery_context_detected("REFINEMENT CENTRE · MODULE-FD67"));
        assert!(refinery_context_detected("PROCESANDO · MATERIALES PRODUCIDOS · TIEMPO RESTANTE 23m 29s"));
        assert!(!refinery_context_detected("[FASE:CONFIGURACION] 180 210 240"));
        assert!(!refinery_context_detected("[FASE:COLA_CONFIRMADA] PROCESSING"));
        assert!(!refinery_context_detected("REFINERY CAPACITY 100%"));
        assert!(!refinery_context_detected("REFINERY SYSTEM · PROCESSING · TIME REMAINING 02:31"));
        assert!(!refinery_context_detected("PROCESSING · SELECTED MATERIALS · TIME REMAINING 02:31"));
    }

    #[test]
    fn refinery_context_normalization_removes_spanish_accents() {
        assert_eq!(refinery_context_normalize("SISTEMA DE REFINERÍA"), "sistemaderefineria");
    }

    #[test]
    fn refinery_preview_base64_uses_standard_padding() {
        assert_eq!(encode_base64(b""), "");
        assert_eq!(encode_base64(b"f"), "Zg==");
        assert_eq!(encode_base64(b"fo"), "Zm8=");
        assert_eq!(encode_base64(b"foo"), "Zm9v");
    }

    #[test]
    fn starvein_frame_voting_keeps_same_y_text_from_different_panels_separate() {
        let frames = vec![
            vec![(200.0, 100.0, "Corundum +1%".to_string()), (201.0, 125.0, "CORUNDUM [FBR] 504 132".to_string())],
            vec![(201.0, 101.0, "Corundum +1%".to_string()), (200.0, 126.0, "CORUNDUM [FBR] 504 132".to_string())],
        ];
        assert_eq!(
            merge_refinery_ocr_frames(&frames),
            "Corundum +1%\nCORUNDUM [FBR] 504 132"
        );
    }

    #[test]
    fn starvein_frame_voting_prefers_repeated_ocr_reading() {
        let frames = vec![
            vec![(100.0, 100.0, "Quantanium 575 SCU".to_string())],
            vec![(102.0, 101.0, "Quantanium S75 SCU".to_string())],
            vec![(99.0, 100.0, "Quantanium 575 SCU".to_string())],
            vec![(101.0, 100.0, "Quantanium 575 SCU".to_string())],
            vec![(100.0, 100.0, "Quantanium 575 SCU".to_string())],
        ];
        assert_eq!(merge_refinery_ocr_frames(&frames), "Quantanium 575 SCU");
    }

    #[test]
    fn starvein_frame_voting_keeps_rows_with_partial_frame_failures() {
        let frames = vec![
            vec![(100.0, 100.0, "Quantanium 575 SCU".to_string()), (150.0, 100.0, "Laranite 200 SCU".to_string())],
            vec![(101.0, 100.0, "Quantanium 575 SCU".to_string())],
            vec![(99.0, 100.0, "Quantanium 575 SCU".to_string()), (151.0, 100.0, "Laranite 200 SCU".to_string())],
        ];
        assert_eq!(merge_refinery_ocr_frames(&frames), "Quantanium 575 SCU\nLaranite 200 SCU");
    }

    #[test]
    fn starvein_frame_voting_does_not_merge_adjacent_table_rows() {
        let frames = vec![
            vec![(100.0, 100.0, "Quantanium 575 SCU".to_string()), (145.0, 100.0, "Laranite 200 SCU".to_string())],
            vec![(101.0, 100.0, "Quantanium 575 SCU".to_string()), (146.0, 100.0, "Laranite 200 SCU".to_string())],
        ];
        assert_eq!(merge_refinery_ocr_frames(&frames), "Quantanium 575 SCU\nLaranite 200 SCU");
    }
}

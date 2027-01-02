#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use chrono::{DateTime, Duration as ChronoDuration, Utc};
use serde::Serialize;
use futures_util::{SinkExt, StreamExt};
use tokio_tungstenite::{connect_async, tungstenite::{client::IntoClientRequest, http::header::AUTHORIZATION, http::HeaderValue, Message}};
use std::{
    fs::File,
    io::{BufRead, BufReader, Seek, SeekFrom},
    path::PathBuf,
    sync::{atomic::{AtomicBool, Ordering}, Arc, Mutex},
    thread,
    time::{Duration, Instant},
    process::Command,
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
use tauri::{AppHandle, Emitter, Manager, State, WebviewBuilder, WebviewUrl};
use tauri::{LogicalPosition, WebviewWindowBuilder};
use tauri_plugin_global_shortcut::GlobalShortcutExt;

const DEFAULT_LOG_PATH: &str =
    r"C:\Program Files\Roberts Space Industries\StarCitizen\LIVE\Game.log";
const CREDENTIAL_SERVICE: &str = "Starlight Companion";
const CREDENTIAL_USER: &str = "telemetry-passphrase";
const RECOVERY_HOURS: i64 = 168;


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




#[tauri::command]
fn show_starlight_web(app: AppHandle) -> Result<(), String> {
    let webview = app.get_webview("starlight-web")
        .ok_or_else(|| "La vista web integrada no está disponible.".to_string())?;
    webview.show().map_err(|error| format!("No se pudo mostrar la web: {error}"))
}

#[tauri::command]
fn hide_starlight_web(app: AppHandle) -> Result<(), String> {
    let webview = app.get_webview("starlight-web")
        .ok_or_else(|| "La vista web integrada no está disponible.".to_string())?;
    webview.hide().map_err(|error| format!("No se pudo ocultar la web: {error}"))
}


#[tauri::command]
fn is_star_citizen_running() -> bool {
    let mut command = Command::new("tasklist");
    command.args(["/FI", "IMAGENAME eq StarCitizen.exe", "/NH"]);
    // tasklist is polled by the UI. On Windows it must not create a visible console window.
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    command.output()
        .map(|output| String::from_utf8_lossy(&output.stdout).to_ascii_lowercase().contains("starcitizen.exe"))
        .unwrap_or(false)
}

#[tauri::command]
fn show_overlay(app: AppHandle) -> Result<(), String> {
    if !is_star_citizen_running() { return Err("StarCitizen.exe no está ejecutándose. El overlay solo se abre dentro del juego.".into()); }
    if let Some(window) = app.get_webview_window("starlight-overlay") {
        return window.show().map_err(|error| error.to_string());
    }
    WebviewWindowBuilder::new(&app, "starlight-overlay", WebviewUrl::App("index.html?overlay=1".into()))
        .title("Starlight Overlay")
        .inner_size(720.0, 82.0)
        .position(300.0, 22.0)
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .focused(false)
        .build()
        .map(|_| ())
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn hide_overlay(app: AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("starlight-overlay") {
        window.hide().map_err(|error| error.to_string())
    } else {
        Ok(())
    }
}

#[tauri::command]
fn set_overlay_shortcut(app: AppHandle, shortcut: String) -> Result<(), String> {
    app.global_shortcut().unregister_all().map_err(|error| error.to_string())?;
    app.global_shortcut().register(shortcut.as_str()).map_err(|error| error.to_string())
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().with_handler(|app, _shortcut, event| {
            if event.state() == tauri_plugin_global_shortcut::ShortcutState::Pressed {
                if !is_star_citizen_running() {
                    let _ = app.emit("overlay-status", serde_json::json!({ "visible": false, "message": "Atajo ignorado · esperando StarCitizen.exe" }));
                    return;
                }
                if let Some(window) = app.get_webview_window("starlight-overlay") {
                    let visible = window.is_visible().unwrap_or(false);
                    let result = if visible { window.hide() } else { window.show() };
                    match result {
                        Ok(()) => { let _ = app.emit("overlay-status", serde_json::json!({ "visible": !visible, "message": if visible { "Overlay oculto" } else { "Overlay visible" } })); }
                        Err(error) => { let _ = app.emit("overlay-status", serde_json::json!({ "error": error.to_string(), "message": "No se pudo cambiar la visibilidad del overlay" })); }
                    }
                } else {
                    let result = WebviewWindowBuilder::new(app, "starlight-overlay", WebviewUrl::App("index.html?overlay=1".into()))
                        .title("Starlight Overlay")
                        .inner_size(720.0, 82.0)
                        .position(300.0, 22.0)
                        .decorations(false)
                        .transparent(true)
                        .always_on_top(true)
                        .skip_taskbar(true)
                        .resizable(false)
                        .focused(false)
                        .build();
                    match result {
                        Ok(_) => { let _ = app.emit("overlay-status", serde_json::json!({ "visible": true, "message": "Overlay visible" })); }
                        Err(error) => { let _ = app.emit("overlay-status", serde_json::json!({ "error": error.to_string(), "message": "No se pudo crear el overlay" })); }
                    }
                }
            }
        }).build())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(CompanionListenerState { running: Arc::new(AtomicBool::new(false)) })
        .manage(MonitorState {
            running: Arc::new(AtomicBool::new(true)),
            path: Arc::new(Mutex::new(PathBuf::from(DEFAULT_LOG_PATH))),
        })
        .setup(|app| {
            let main_window = app.get_window("main")
                .ok_or("No se encontró la ventana principal")?;
            let scale = main_window.scale_factor()?;
            let initial_size = main_window.inner_size()?;
            let initial_width = initial_size.width as f64 / scale;
            let initial_height = (initial_size.height as f64 / scale - 48.0).max(100.0);
            let webview = main_window.add_child(
                WebviewBuilder::new(
                    "starlight-web",
                    WebviewUrl::External("https://starlight-corporation-test-d1.eddiekasatka.workers.dev/".parse().expect("URL de Starlight Corporation válida")),
                ),
                LogicalPosition::new(0.0, 48.0),
                tauri::LogicalSize::new(initial_width, initial_height),
            )?;
            webview.hide()?;
            let child = webview.clone();
            let resize_window = main_window.clone();
            main_window.on_window_event(move |event| {
                if let tauri::WindowEvent::Resized(size) = event {
                    let scale = resize_window.scale_factor().unwrap_or(1.0);
                    let width = size.width as f64 / scale;
                    let height = (size.height as f64 / scale - 48.0).max(100.0);
                    let _ = child.set_position(LogicalPosition::new(0.0, 48.0));
                    let _ = child.set_size(tauri::LogicalSize::new(width, height));
                }
            });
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
            let location_cache: Arc<Mutex<Option<CachedLocation>>> = Arc::new(Mutex::new(None));
            let monitor_location = Arc::clone(&location_cache);
            let handle = app.handle().clone();
            thread::spawn(move || monitor_loop(handle, running, path, monitor_location));
            let handle = app.handle().clone();
            thread::spawn(move || telemetry_loop(handle, location_cache));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            is_star_citizen_running,
            set_overlay_shortcut,
            show_overlay,
            hide_overlay,
            set_log_path,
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
            unlink_companion_device,
            show_starlight_web,
            hide_starlight_web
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


}

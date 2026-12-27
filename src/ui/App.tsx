import { useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { parseCommerceLine, ACTIVITY_CATEGORIES, type ActivityCategory, type CommerceEvent } from "../domain/commerce";
import { UpdateNotice } from "./UpdateNotice";

type LogLinePayload = { line: string; line_number: number };
type VerifiedCommercePayload = { line: string; line_number: number; location: string | null };
type MonitorStatus = { running: boolean; watching: boolean; path: string };
type GameMetadata = { gameVersion?: string | null; game_version?: string | null; username?: string | null };
type Section = "dashboard" | ActivityCategory | "ajustes";
type TrackedCommerceEvent = CommerceEvent & { capturedAt?: number; verified?: boolean; uploadedAt?: string; uploadId?: string };
const DEFAULT_LOG_PATH = "C:\\Program Files\\Roberts Space Industries\\StarCitizen\\LIVE\\Game.log";
const HISTORY_KEY = "starlight.commerceHistory";
const CATEGORIES = ACTIVITY_CATEGORIES.filter(item => item.value !== "sin_clasificar");

export function App() {
  const [section, setSection] = useState<Section>("dashboard");
  const [logPath, setLogPath] = useState(DEFAULT_LOG_PATH);
  const [watching, setWatching] = useState(false);
  const [monitorMessage, setMonitorMessage] = useState("Esperando Game.log");
  const [error, setError] = useState("");
  const [telemetryPassphrase, setTelemetryPassphrase] = useState("");
  const [telemetryMessage, setTelemetryMessage] = useState("Telemetría sin configurar");
  const [companionLinked, setCompanionLinked] = useState(false);
  const [companionPairing, setCompanionPairing] = useState<{ pairingId: string; userCode: string; pollSecret: string; expiresAt: string } | null>(null);
  const [companionPairingMessage, setCompanionPairingMessage] = useState("");
  const [companionImportSessions, setCompanionImportSessions] = useState<{ id: string; activity_type: string; created_at: string; expires_at: string }[]>([]);
  const [importSelection, setImportSelection] = useState<Record<string, boolean>>({});
  const [uploadingEventIds, setUploadingEventIds] = useState<Record<string, boolean>>({});
  const [activityUploadMessage, setActivityUploadMessage] = useState("");
  const [balance, setBalance] = useState<number | null>(null);
  const [metadata, setMetadata] = useState<GameMetadata>({ gameVersion: null, username: null });
  const [events, setEvents] = useState<TrackedCommerceEvent[]>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(HISTORY_KEY) ?? "[]") as TrackedCommerceEvent[];
      const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
      return saved.filter(item => (item.capturedAt ?? 0) >= cutoff)
        .map(item => ({ ...item, activityCategory: item.activityCategory ?? "sin_clasificar", verified: item.verified === true || Boolean(item.location) }))
        .slice(0, 3000);
    } catch { return []; }
  });
  const [currentPage, setCurrentPage] = useState(1);
  const PAGE_SIZE = 12;
  const [commodityNames] = useState<Record<string, string>>(() => {
    try { return JSON.parse(localStorage.getItem("starlight.commodityNames") ?? "{}") as Record<string, string>; }
    catch { return {}; }
  });

  useEffect(() => { localStorage.setItem(HISTORY_KEY, JSON.stringify(events)); }, [events]);

  useEffect(() => {
    let active = true;
    void invoke<boolean>("get_companion_linked").then(linked => {
      if (active) setCompanionLinked(linked);
    }).catch(() => {
      if (active) setCompanionLinked(false);
    });
    return () => { active = false; };
  }, []);

  const mergeLines = (lines: LogLinePayload[]) => {
    const parsed = lines.map(item => parseCommerceLine(item.line, item.line_number))
      .filter((item): item is CommerceEvent => item !== null);
    if (!parsed.length) return;
    setEvents(current => {
      const known = new Set(current.map(item => `${item.timestamp ?? ""}|${item.kind}|${item.raw}`));
      const additions: TrackedCommerceEvent[] = [];
      for (const event of parsed) {
        const key = `${event.timestamp ?? ""}|${event.kind}|${event.raw}`;
        if (known.has(key)) continue;
        known.add(key);
        additions.push({ ...event, id: `log-${event.timestamp ?? "unknown"}-${event.sourceLine}`, capturedAt: Date.now(), verified: false });
      }
      return [...additions, ...current]
        .filter(item => ((item as CommerceEvent & { capturedAt?: number }).capturedAt ?? Date.now()) >= Date.now() - 7 * 24 * 60 * 60 * 1000)
        .slice(0, 3000);
    });
  };

  useEffect(() => {
    let active = true;
    let unlisten: Array<() => void> = [];
    (async () => {
      try {
        unlisten.push(await listen<LogLinePayload>("game-log-line", ({ payload }) => { if (active) mergeLines([payload]); }));
        unlisten.push(await listen<string>("game-log-error", ({ payload }) => { if (active) setError(payload); }));
        unlisten.push(await listen<string>("game-log-status", ({ payload }) => {
          if (!active) return;
          setMonitorMessage(payload);
          setWatching(payload.toLowerCase().includes("detectado") || payload.toLowerCase().includes("recuper") || payload.toLowerCase().includes("reanudado"));
        }));
        unlisten.push(await listen<number>("telemetry-balance", ({ payload }) => { if (active) setBalance(payload); }));
        unlisten.push(await listen<VerifiedCommercePayload>("game-log-commerce-verified", ({ payload }) => {
          if (!active) return;
          const parsed = parseCommerceLine(payload.line, payload.line_number);
          if (!parsed) return;
          setEvents(current => current.map(event => event.raw === parsed.raw && event.kind === parsed.kind && event.timestamp === parsed.timestamp
            ? { ...event, verified: true, location: payload.location ?? event.location } : event));
        }));
        unlisten.push(await listen<string>("telemetry-status", ({ payload }) => { if (active) setTelemetryMessage(payload); }));
        const status = await invoke<MonitorStatus>("get_monitor_status");
        if (!active) return;
        setLogPath(status.path);
        setWatching(status.watching);
        const [recovered, gameMetadata] = await Promise.all([
          invoke<LogLinePayload[]>("get_recent_commerce_events"),
          invoke<GameMetadata>("get_game_metadata")
        ]);
        if (active) {
          mergeLines(recovered);
          setMetadata({ gameVersion: gameMetadata.gameVersion ?? gameMetadata.game_version ?? null, username: gameMetadata.username ?? null });
        }
      } catch {
        if (active) setError("No se pudo inicializar el monitor local de Game.log.");
      }
    })();
    return () => { active = false; unlisten.forEach(fn => fn()); };
  }, []);


  useEffect(() => {
    if (!companionPairing) return;
    let active = true;
    const poll = async () => {
      try {
        const linked = await invoke<boolean>("poll_companion_pairing", {
          pairingId: companionPairing.pairingId,
          pollSecret: companionPairing.pollSecret
        });
        if (active && linked) {
          setCompanionLinked(true);
          setCompanionPairing(null);
          setCompanionPairingMessage("Starlight App se ha vinculado correctamente a tu cuenta.");
        }
      } catch (reason) {
        if (active) setCompanionPairingMessage(String(reason));
      }
    };
    void poll();
    const timer = window.setInterval(poll, 2500);
    return () => { active = false; window.clearInterval(timer); };
  }, [companionPairing]);

  useEffect(() => {
    if (!companionLinked) { setCompanionImportSessions([]); return; }
    let active = true;
    const refresh = async () => {
      try {
        const sessions = await invoke<{ id: string; activity_type: string; created_at: string; expires_at: string }[]>("get_companion_pending_imports");
        if (active) {
          setCompanionImportSessions(sessions);
          setImportSelection(current => {
            const validIds = new Set(sessions.map(session => session.id));
            return Object.fromEntries(Object.entries(current).filter(([id]) => validIds.has(id)));
          });
        }
      } catch {
        if (active) setCompanionLinked(false);
      }
    };
    void refresh();
    const timer = window.setInterval(refresh, 4000);
    return () => { active = false; window.clearInterval(timer); };
  }, [companionLinked]);

  async function beginCompanionPairing() {
    setError("");
    setCompanionPairingMessage("Generando código de vinculación…");
    try {
      const result = await invoke<{ pairingId: string; userCode: string; pollSecret: string; expiresAt: string }>("start_companion_pairing");
      setCompanionPairing(result);
      setCompanionPairingMessage("Introduce el código en Starlight Corporation para autorizar este equipo.");
    } catch (reason) {
      setCompanionPairingMessage(String(reason));
    }
  }

  async function unlinkCompanion() {
    setError("");
    try {
      await invoke("unlink_companion_device");
      setCompanionLinked(false);
      setCompanionImportSessions([]);
      setCompanionPairing(null);
      setCompanionPairingMessage("Dispositivo desvinculado.");
    } catch (reason) {
      setError(String(reason));
    }
  }

  async function copyCompanionCode() {
    if (!companionPairing) return;
    try {
      await navigator.clipboard.writeText(companionPairing.userCode);
      setCompanionPairingMessage("Código copiado. Puedes pegarlo directamente en el perfil de Starlight Corporation.");
    } catch {
      setCompanionPairingMessage("No se pudo copiar automáticamente. Selecciona el código mostrado y cópialo manualmente.");
    }
  }

  async function uploadCompanionEvent(eventId: string) {
    const event = events.find(item => item.id === eventId);
    if (!event) return;
    if (!companionLinked) {
      setActivityUploadMessage("Vincula primero Starlight App desde Ajustes → Integración con Starlight Corporation.");
      return;
    }
    if (!event.activityCategory || event.activityCategory === "sin_clasificar") {
      setActivityUploadMessage("Asocia primero este registro a Comercio, Minería terrestre, Minería espacial o Salvamento.");
      return;
    }
    if (event.uploadedAt || uploadingEventIds[eventId]) return;

    const activityTypeByCategory: Record<string, string> = {
      comercio: "commerce",
      mineria_terrestre: "terrestrial_mining",
      mineria_espacial: "space_mining",
      salvamento: "salvaging"
    };
    const activityType = activityTypeByCategory[event.activityCategory];
    if (!activityType) return;

    setUploadingEventIds(current => ({ ...current, [eventId]: true }));
    setActivityUploadMessage("Enviando registro a Starlight Corporation…");
    const records = [{
      id: event.id,
      timestamp: event.timestamp,
      kind: event.kind,
      commodityGuid: event.commodityGuid ?? null,
      commodityName: commodityNames[event.commodityGuid ?? ""]?.trim() || event.commodityName || null,
      scu: event.scu,
      amountUec: event.amountUec,
      location: event.location ?? event.terminalId ?? null,
      verified: event.verified === true,
      gameVersion: metadata.gameVersion ?? metadata.game_version ?? null
    }];
    try {
      const receipt = await invoke<{ id: string; count: number }>("upload_companion_activity", { activityType, records });
      const uploadedAt = new Date().toISOString();
      setEvents(current => current.map(item => item.id === eventId ? { ...item, uploadedAt, uploadId: receipt.id } : item));
      setActivityUploadMessage("Registro enviado. Ya aparece en tu perfil web, en «Registros recibidos desde Starlight App».");
    } catch (reason) {
      setActivityUploadMessage(String(reason));
    } finally {
      setUploadingEventIds(current => {
        const next = { ...current };
        delete next[eventId];
        return next;
      });
    }
  }

  async function sendCompanionImport(sessionId: string) {
    const selectedIds = Object.entries(importSelection).filter(([, selected]) => selected).map(([id]) => id);
    const selectedEvents = events.filter(event => selectedIds.includes(event.id));
    if (!selectedEvents.length) {
      setCompanionPairingMessage("Selecciona al menos una transacción para compartir.");
      return;
    }
    const records = selectedEvents.map(event => ({
      id: event.id,
      timestamp: event.timestamp,
      kind: event.kind,
      commodityGuid: event.commodityGuid ?? null,
      commodityName: commodityNames[event.commodityGuid ?? ""]?.trim() || event.commodityName || null,
      scu: event.scu,
      amountUec: event.amountUec,
      location: event.location ?? event.terminalId ?? null,
      verified: event.verified === true,
      gameVersion: metadata.gameVersion ?? metadata.game_version ?? null
    }));
    try {
      await invoke("complete_companion_import_session", { sessionId, records });
      setCompanionImportSessions(current => current.filter(session => session.id !== sessionId));
      setImportSelection({});
      setCompanionPairingMessage(records.length + " transacciones enviadas a la web. Revisa y completa los campos que falten.");
    } catch (reason) {
      setCompanionPairingMessage(String(reason));
    }
  }

  async function rejectCompanionImport(sessionId: string) {
    try {
      await invoke("reject_companion_import_session", { sessionId });
      setCompanionImportSessions(current => current.filter(session => session.id !== sessionId));
      setImportSelection({});
    } catch (reason) {
      setCompanionPairingMessage(String(reason));
    }
  }

  const sourceEvents = useMemo(
    () => [...events].sort((left, right) => (right.timestamp ?? "").localeCompare(left.timestamp ?? "")),
    [events]
  );

  const visibleEvents = useMemo(() => {
    if (section === "dashboard" || section === "ajustes") return sourceEvents;
    return sourceEvents.filter(event => event.activityCategory === section);
  }, [sourceEvents, section]);

  const totalPages = Math.max(1, Math.ceil(visibleEvents.length / PAGE_SIZE));
  const pageEvents = visibleEvents.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE);

  useEffect(() => { setCurrentPage(1); }, [section]);
  useEffect(() => { if (currentPage > totalPages) setCurrentPage(totalPages); }, [currentPage, totalPages]);

  const purchases = sourceEvents.filter(event => event.kind === "buy").reduce((sum, event) => sum + (event.amountUec ?? 0), 0);
  const sales = sourceEvents.filter(event => event.kind === "sell").reduce((sum, event) => sum + (event.amountUec ?? 0), 0);
  const benefit = sales - purchases;
  const categoryLabels: Record<string, string> = { commerce: "COMERCIO", terrestrial_mining: "MINERÍA TERRESTRE", space_mining: "MINERÍA ESPACIAL", salvaging: "SALVAMENTO" };
  const format = (value: number | null) => value === null ? "—" : new Intl.NumberFormat("de-DE", { useGrouping: true, maximumFractionDigits: 2 }).format(value);
  const formatTimestamp = (value: string | null) => {
    if (!value) return "—";
    const normalized = value.includes("T") ? value : value.replace(" ", "T") + ":00Z";
    const date = new Date(normalized.endsWith("Z") || /[+-]\d{2}:?\d{2}$/.test(normalized) ? normalized : normalized + "Z");
    if (Number.isNaN(date.getTime())) return value;
    return new Intl.DateTimeFormat("es-ES", { timeZone: "Europe/Madrid", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(date);
  };

  function updateCategory(eventId: string, category: ActivityCategory) {
    setEvents(current => current.map(event => event.id === eventId ? { ...event, activityCategory: category } : event));
  }

  async function choosePath() {
    setError("");
    const selected = await open({ multiple: false, directory: false, title: "Seleccionar Game.log", filters: [{ name: "Game.log", extensions: ["log"] }] });
    if (typeof selected === "string") setLogPath(selected);
  }

  async function savePath() {
    setError("");
    try {
      const status = await invoke<MonitorStatus>("set_log_path", { path: logPath });
      setLogPath(status.path);
      setWatching(status.watching);
      const [recovered, gameMetadata] = await Promise.all([
        invoke<LogLinePayload[]>("get_recent_commerce_events"),
        invoke<GameMetadata>("get_game_metadata")
      ]);
      mergeLines(recovered);
      setMetadata({ gameVersion: gameMetadata.gameVersion ?? gameMetadata.game_version ?? null, username: gameMetadata.username ?? null });
    } catch (reason) { setError(String(reason)); }
  }

  async function saveTelemetry() {
    setError("");
    try {
      await invoke("set_telemetry_passphrase", { passphrase: telemetryPassphrase });
      setTelemetryPassphrase("");
      setTelemetryMessage("Contraseña guardada de forma segura; conectando con Star Citizen…");
    } catch (reason) { setError(String(reason)); }
  }

  const navItems: { value: Section; label: string }[] = [
    { value: "dashboard", label: "DASHBOARD" },
    ...CATEGORIES.map(category => ({ value: category.value as Section, label: category.label.toUpperCase() })),
  ];

  return <main className="shell">
    <header className="topbar">
      <img className="brand-logo" src="/brand/star-light-corporation.webp" alt="Emblema de Star Light Corporation" />
      <div className="brand-copy"><h1><span>STARLIGHT</span><strong>CORPORATION</strong><em>APP</em></h1></div>
      <nav className="main-nav" aria-label="Navegación principal">
        {navItems.map(item => <button key={item.value} className={section === item.value ? "active" : ""} onClick={() => setSection(item.value)}>{item.label}</button>)}
      </nav>
      <button className="settings-trigger" onClick={() => setSection("ajustes")} aria-label="Ajustes" title="Ajustes">⚙</button>
    </header>

    {section === "ajustes" ? <section className="settings-panel settings-only">
      <div className="settings-heading"><h2>AJUSTES</h2><button className="settings-close" onClick={() => setSection("dashboard")} aria-label="Cerrar ajustes">×</button></div>
      <div className="settings-section">
        <h3>MONITOR DE GAME.LOG</h3>
        <p>Estado: <strong className={watching ? "green" : "amber"}>{watching ? "Game.log detectado" : "En espera"}</strong>. {monitorMessage}</p>
        <p>Al iniciar, recupera las compras y ventas de todas las sesiones de hoy desde LIVE\\logbackups y el Game.log activo. Después continúa leyendo el archivo activo en tiempo real.</p>
        <div className="pathbar"><input aria-label="Ruta de Game.log" value={logPath} onChange={event => setLogPath(event.target.value)} spellCheck={false}/><button className="secondary-action" onClick={choosePath}>Cambiar ruta…</button><button onClick={savePath}>Guardar ruta</button></div>
      </div>
      <div className="settings-section">
        <h3>TELEMETRÍA DE STAR CITIZEN</h3>
        <p>Activa Game Telemetry en Opciones → Comms, FOIP, VR & Head Tracking y pega aquí la contraseña que muestra el juego. No actives Game Telemetry Actions.</p>
        <div className="pathbar"><input aria-label="Contraseña de telemetría" type="password" autoComplete="off" value={telemetryPassphrase} onChange={event => setTelemetryPassphrase(event.target.value)} placeholder="Contraseña de Game Telemetry"/><button onClick={saveTelemetry}>Guardar contraseña</button></div>
        <p className="telemetry-status">{telemetryMessage}{balance !== null ? ` · Saldo: ${format(balance)} UEC` : ""}</p>
      </div>
      <div className="settings-section companion-settings">
        <h3>INTEGRACIÓN CON STARLIGHT CORPORATION</h3>
        <p>Vincula esta instalación con tu cuenta web para recibir solicitudes de importación. Solo se enviarán las transacciones que selecciones expresamente.</p>
        {companionLinked ? <div className="companion-link-state"><span className="companion-link-dot" /> DISPOSITIVO VINCULADO <button type="button" className="companion-secondary" onClick={unlinkCompanion}>DESVINCULAR</button></div> : <button type="button" className="companion-primary" onClick={beginCompanionPairing} disabled={Boolean(companionPairing)}>VINCULAR CON STARLIGHT CORPORATION</button>}
        {companionPairing && <div className="companion-pairing-card">
          <span className="companion-pairing-label">CÓDIGO DE VINCULACIÓN</span>
          <strong>{companionPairing.userCode}</strong>
          <p>Copia este código y pégalo en el apartado «Integración con Starlight App» de tu perfil web. Caduca en 10 minutos.</p>
          <button type="button" className="companion-secondary" onClick={copyCompanionCode}>COPIAR CÓDIGO</button>
        </div>}
        {companionPairingMessage && <p className="companion-feedback" role="status">{companionPairingMessage}</p>}
      </div>
      <div className="settings-section"><h3>ACTUALIZACIONES</h3><p>La comprobación e instalación permanecerán desactivadas hasta configurar el servidor y las claves de firma.</p><UpdateNotice/></div>
      {error && <div className="error">{error}</div>}
    </section> : <>
      <section className="dashboard-summary">
        <div className="summary-item"><label>VERSIÓN DEL JUEGO</label><strong>{metadata.gameVersion ?? "—"}</strong></div>
        <div className="summary-item"><label>USUARIO</label><strong>{metadata.username ?? "—"}</strong></div>
        <div className="summary-item"><label>COMPRAS</label><strong className="red">{format(purchases)} <small>UEC</small></strong></div>
        <div className="summary-item"><label>VENTAS</label><strong className="green">{format(sales)} <small>UEC</small></strong></div>
        <div className="summary-item"><label>BENEFICIO</label><strong className={benefit >= 0 ? "green" : "red"}>{format(benefit)} <small>UEC</small></strong></div>
        <div className="summary-item"><label>SALDO ACTUAL</label><strong>{balance === null ? "—" : format(balance)} <small>UEC</small></strong></div>
      </section>
      {section === "dashboard" && <section className="intro"><span className="eyebrow">CENTRO DE ACTIVIDAD</span><h2>Actividad reciente</h2><p>Todas las transacciones detectadas en Game.log. Clasifica cada registro desde el desplegable solo si quieres compartirlo en una actividad.</p></section>}
      {section !== "dashboard" && <section className="intro section-intro"><span className="eyebrow">ACTIVIDAD CLASIFICADA</span><h2>{navItems.find(item => item.value === section)?.label}</h2><p>Registros asignados a esta actividad.</p></section>}
      {companionImportSessions.length > 0 && <section className="companion-import-panel">
        <div className="companion-import-heading"><div><span className="eyebrow">SOLICITUD WEB</span><h3>IMPORTAR A {categoryLabels[companionImportSessions[0].activity_type as keyof typeof categoryLabels] ?? "ACTIVIDAD"}</h3><p>Selecciona las transacciones de los últimos 7 días que quieres compartir.</p></div><span className="companion-import-count">{companionImportSessions.length} PENDIENTE{companionImportSessions.length===1?"":"S"}</span></div>
        <div className="companion-import-list">
          {sourceEvents.slice(0,200).map(event => <label key={event.id} className="companion-import-row">
            <input type="checkbox" checked={Boolean(importSelection[event.id])} onChange={change => setImportSelection(current => ({...current,[event.id]:change.target.checked}))}/>
            <span className={event.kind==="buy"?"buy":"sell"}>{event.kind==="buy"?"COMPRA":"VENTA"}</span>
            <span className="companion-import-name">{commodityNames[event.commodityGuid ?? ""]?.trim() || event.commodityName || "Mercancía desconocida"}</span>
            <span>{format(event.scu)} SCU</span>
            <strong>{format(event.amountUec)} UEC</strong>
            <i className={event.verified?"verified":"unverified"} title={event.verified?"Verificada":"Sin verificar"}/>
          </label>)}
          {sourceEvents.length===0 && <p>No hay transacciones locales disponibles para importar.</p>}
        </div>
        <div className="companion-import-actions">
          <span>{Object.values(importSelection).filter(Boolean).length} seleccionadas</span>
          <button type="button" className="companion-secondary" onClick={()=>rejectCompanionImport(companionImportSessions[0].id)}>RECHAZAR</button>
          <button type="button" className="companion-primary" onClick={()=>sendCompanionImport(companionImportSessions[0].id)}>ENVIAR SELECCIÓN</button>
        </div>
      </section>}
      <section className="panel activity-panel">
        {activityUploadMessage && <p className="activity-upload-feedback" role="status">{activityUploadMessage}</p>}
        <div className="panel-heading">
          <div><h3>{section === "dashboard" ? "TRANSACCIONES DETECTADAS" : "REGISTROS DE ACTIVIDAD"}</h3><p>Historial local · últimos 7 días</p></div>
          <div className={`game-log-status ${watching ? "is-detected" : "is-waiting"}`} role="status" aria-label={watching ? "Game.log activo" : "Game.log en espera"}>
            <span className="game-log-status-dot" aria-hidden="true" />
            <span>GAME.LOG</span>
          </div>
        </div>
        <div className="table-wrap"><table><thead><tr><th className="center-column">FECHA · HORA</th><th className="center-column">TIPO</th><th className="center-column">LUGAR</th><th className="center-column">MERCANCÍA</th><th className="numeric-column">CANTIDAD</th><th className="numeric-column">IMPORTE / SCU</th><th className="numeric-column">IMPORTE TOTAL</th>{section === "dashboard" && <th>ASOCIAR ACTIVIDAD</th>}<th>ENVÍO A WEB</th></tr></thead>
          <tbody>{pageEvents.map(event => <tr key={event.id}>
            <td className="timestamp-cell center-column"><span className="verification-state" title={event.verified ? "Transacción verificada mediante telemetría" : "Transacción detectada, sin verificación de telemetría"} aria-label={event.verified ? "Verificada" : "Sin verificar"}><span className={`verification-dot ${event.verified ? "is-verified" : "is-unverified"}`} aria-hidden="true" /></span>{formatTimestamp(event.timestamp)}</td>
            <td className="center-column"><span className={event.kind === "buy" ? "tag buy" : "tag sell"}>{event.kind === "buy" ? "COMPRA" : "VENTA"}</span></td>
            <td className="center-column">{event.location ?? event.terminalId ?? "—"}</td>
            <td className="commodity-cell center-column">{event.commodityGuid ? <>{commodityNames[event.commodityGuid]?.trim() || event.commodityName || "Mercancía desconocida"}<small className="guid-subline" title={event.commodityGuid}>{event.commodityGuid.slice(0, 8)}</small></> : "—"}</td>
            <td className="numeric-column">{format(event.scu)} <small>SCU</small></td><td className="numeric-column">{event.scu && event.amountUec !== null ? format(event.amountUec / event.scu) : "—"} <small>UEC</small></td><td className="numeric-column">{format(event.amountUec)} <small>UEC</small></td>
            {section === "dashboard" && <td><select className="category-select" aria-label={`Asociar transacción ${event.timestamp ?? event.id} a una actividad`} value={event.activityCategory ?? "sin_clasificar"} onChange={eventTarget => updateCategory(event.id, eventTarget.target.value as ActivityCategory)}><option value="sin_clasificar">Sin asociar</option>{CATEGORIES.map(category => <option key={category.value} value={category.value}>{category.label}</option>)}</select></td>}
            <td className="activity-action-cell">{event.uploadedAt ? <span className="activity-uploaded" title={`Enviada el ${formatTimestamp(event.uploadedAt)}`}>ENVIADA</span> : <button type="button" className="activity-upload-button" disabled={!companionLinked || !event.activityCategory || event.activityCategory === "sin_clasificar" || Boolean(uploadingEventIds[event.id])} title={!companionLinked ? "Vincula Starlight App desde Ajustes" : event.activityCategory === "sin_clasificar" ? "Asocia primero una actividad" : "Enviar este registro a Starlight Corporation"} onClick={() => void uploadCompanionEvent(event.id)}>{uploadingEventIds[event.id] ? "SUBIENDO…" : !companionLinked ? "VINCULA APP" : event.activityCategory === "sin_clasificar" ? "ASOCIA" : "SUBIR"}</button>}</td>
          </tr>)}</tbody></table>
          {visibleEvents.length > 0 && <div className="pagination" aria-label="Paginación del historial"><span>{(currentPage - 1) * PAGE_SIZE + 1}–{Math.min(currentPage * PAGE_SIZE, visibleEvents.length)} de {visibleEvents.length}</span><div><button disabled={currentPage === 1} onClick={() => setCurrentPage(page => Math.max(1, page - 1))}>Anterior</button><strong>Página {currentPage} de {totalPages}</strong><button disabled={currentPage === totalPages} onClick={() => setCurrentPage(page => Math.min(totalPages, page + 1))}>Siguiente</button></div></div>}
          {visibleEvents.length === 0 && <div className="empty">{section === "dashboard" ? "Todavía no hay transacciones detectadas. Se mostrarán aquí al recuperar el historial o detectar nuevas operaciones." : "Todavía no hay registros clasificados en esta actividad."}</div>}
        </div>
      </section>
      <footer>STARLIGHT CORPORATION <span>·</span> APP 0.4.17 <span>·</span> PROCESAMIENTO LOCAL</footer>
    </>}
  </main>;
}

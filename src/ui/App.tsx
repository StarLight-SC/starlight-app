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
  const [balance, setBalance] = useState<number | null>(null);
  const [metadata, setMetadata] = useState<GameMetadata>({ gameVersion: null, username: null });
  const [events, setEvents] = useState<CommerceEvent[]>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(HISTORY_KEY) ?? "[]") as (CommerceEvent & { capturedAt?: number })[];
      const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
      return saved.filter(item => (item.capturedAt ?? 0) >= cutoff)
        .map(item => ({ ...item, activityCategory: item.activityCategory ?? "sin_clasificar" }))
        .slice(0, 3000);
    } catch { return []; }
  });
  const [sample, setSample] = useState("");
  const [mode, setMode] = useState<"live" | "sample">("live");
  const [currentPage, setCurrentPage] = useState(1);
  const PAGE_SIZE = 12;
  const [commodityNames] = useState<Record<string, string>>(() => {
    try { return JSON.parse(localStorage.getItem("starlight.commodityNames") ?? "{}") as Record<string, string>; }
    catch { return {}; }
  });

  useEffect(() => { localStorage.setItem(HISTORY_KEY, JSON.stringify(events)); }, [events]);

  const mergeLines = (lines: LogLinePayload[]) => {
    const parsed = lines.map(item => parseCommerceLine(item.line, item.line_number))
      .filter((item): item is CommerceEvent => item !== null);
    if (!parsed.length) return;
    setEvents(current => {
      const known = new Set(current.map(item => `${item.timestamp ?? ""}|${item.kind}|${item.raw}`));
      const additions: CommerceEvent[] = [];
      for (const event of parsed) {
        const key = `${event.timestamp ?? ""}|${event.kind}|${event.raw}`;
        if (known.has(key)) continue;
        known.add(key);
        additions.push({ ...event, id: `log-${event.timestamp ?? "unknown"}-${event.sourceLine}`, capturedAt: Date.now() } as CommerceEvent & { capturedAt: number });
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
          if (!active || !payload.location) return;
          const parsed = parseCommerceLine(payload.line, payload.line_number);
          if (!parsed) return;
          setEvents(current => current.map(event => event.raw === parsed.raw && event.kind === parsed.kind && event.timestamp === parsed.timestamp
            ? { ...event, location: payload.location } : event));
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

  const sourceEvents = useMemo(() => mode === "sample"
    ? sample.split(/\r?\n/).flatMap((line, index) => {
        const event = parseCommerceLine(line, index + 1);
        return event ? [event] : [];
      })
    : events, [mode, sample, events]);

  const visibleEvents = useMemo(() => {
    if (section === "dashboard" || section === "ajustes") return sourceEvents;
    return sourceEvents.filter(event => event.activityCategory === section);
  }, [sourceEvents, section]);

  const totalPages = Math.max(1, Math.ceil(visibleEvents.length / PAGE_SIZE));
  const pageEvents = visibleEvents.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE);

  useEffect(() => { setCurrentPage(1); }, [section, mode]);
  useEffect(() => { if (currentPage > totalPages) setCurrentPage(totalPages); }, [currentPage, totalPages]);

  const purchases = sourceEvents.filter(event => event.kind === "buy").reduce((sum, event) => sum + (event.amountUec ?? 0), 0);
  const sales = sourceEvents.filter(event => event.kind === "sell").reduce((sum, event) => sum + (event.amountUec ?? 0), 0);
  const format = (value: number | null) => value === null ? "—" : new Intl.NumberFormat("es-ES", { maximumFractionDigits: 2 }).format(value);
  const formatTimestamp = (value: string | null) => {
    if (!value) return "—";
    const normalized = value.includes("T") ? value : value.replace(" ", "T") + ":00Z";
    const date = new Date(normalized.endsWith("Z") || /[+-]\d{2}:?\d{2}$/.test(normalized) ? normalized : normalized + "Z");
    if (Number.isNaN(date.getTime())) return value;
    return new Intl.DateTimeFormat("es-ES", { timeZone: "Europe/Madrid", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(date);
  };

  function updateCategory(eventId: string, category: ActivityCategory) {
    if (mode !== "live") return;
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
      <div className="settings-section"><h3>ACTUALIZACIONES</h3><p>La comprobación e instalación permanecerán desactivadas hasta configurar el servidor y las claves de firma.</p><UpdateNotice/></div>
      {error && <div className="error">{error}</div>}
    </section> : <>
      <section className="dashboard-summary">
        <div className="summary-item"><label>VERSIÓN DEL JUEGO</label><strong>{metadata.gameVersion ?? "—"}</strong></div>
        <div className="summary-item"><label>USUARIO</label><strong>{metadata.username ?? "—"}</strong></div>
        <div className="summary-item"><label>COMPRAS</label><strong className="red">{format(purchases)} <small>UEC</small></strong></div>
        <div className="summary-item"><label>VENTAS</label><strong className="green">{format(sales)} <small>UEC</small></strong></div>
        <div className="summary-item"><label>SALDO ACTUAL</label><strong>{balance === null ? "—" : format(balance)} <small>UEC</small></strong></div>
      </section>
      {section === "dashboard" && <section className="intro"><span className="eyebrow">CENTRO DE ACTIVIDAD</span><h2>Actividad reciente</h2><p>Todas las transacciones detectadas en Game.log. Asigna cada registro a su actividad desde el desplegable.</p></section>}
      {section !== "dashboard" && <section className="intro section-intro"><span className="eyebrow">ACTIVIDAD CLASIFICADA</span><h2>{navItems.find(item => item.value === section)?.label}</h2><p>Registros asignados a esta actividad.</p></section>}
      <section className="panel activity-panel">
        <div className="panel-heading">
          <div><h3>{section === "dashboard" ? "TRANSACCIONES DETECTADAS" : "REGISTROS DE ACTIVIDAD"}</h3><p>{mode === "live" ? "Historial local · últimos 7 días" : "Análisis manual de una muestra pegada"}</p></div>
          {section === "dashboard" && <div className="mode-switch"><button className={mode === "live" ? "selected" : ""} onClick={() => setMode("live")}>En vivo</button><button className={mode === "sample" ? "selected" : ""} onClick={() => setMode("sample")}>Probar muestra</button></div>}
        </div>
        {mode === "sample" && section === "dashboard" && <textarea value={sample} onChange={event => setSample(event.target.value)} placeholder="Pega líneas de Game.log con SendCommodityBuyRequest o SendCommoditySellRequest…"/>}
        <div className="table-wrap"><table><thead><tr><th>FECHA · HORA</th><th>TIPO</th><th>LUGAR</th><th>MERCANCÍA</th><th className="numeric-column">CANTIDAD</th><th className="numeric-column">IMPORTE / SCU</th><th className="numeric-column">IMPORTE TOTAL</th>{section === "dashboard" && <th>CLASIFICAR</th>}</tr></thead>
          <tbody>{pageEvents.map(event => <tr key={event.id}>
            <td className="timestamp-cell">{formatTimestamp(event.timestamp)}</td>
            <td><span className={event.kind === "buy" ? "tag buy" : "tag sell"}>{event.kind === "buy" ? "COMPRA" : "VENTA"}</span></td>
            <td>{event.location ?? event.terminalId ?? "—"}</td>
            <td className="commodity-cell">{event.commodityGuid ? <>{commodityNames[event.commodityGuid]?.trim() || event.commodityName || "Mercancía desconocida"}<small className="guid-subline" title={event.commodityGuid}>{event.commodityGuid.slice(0, 8)}</small></> : "—"}</td>
            <td className="numeric-column">{format(event.scu)} <small>SCU</small></td><td className="numeric-column">{event.scu && event.amountUec !== null ? format(event.amountUec / event.scu) : "—"} <small>UEC</small></td><td className="numeric-column">{format(event.amountUec)} <small>UEC</small></td>
            {section === "dashboard" && <td><select className="category-select" aria-label={`Clasificar transacción ${event.timestamp ?? event.id}`} value={event.activityCategory ?? "sin_clasificar"} disabled={mode !== "live"} onChange={eventTarget => updateCategory(event.id, eventTarget.target.value as ActivityCategory)}><option value="sin_clasificar">Sin clasificar</option>{CATEGORIES.map(category => <option key={category.value} value={category.value}>{category.label}</option>)}</select></td>}
          </tr>)}</tbody></table>
          {visibleEvents.length > 0 && <div className="pagination" aria-label="Paginación del historial"><span>{(currentPage - 1) * PAGE_SIZE + 1}–{Math.min(currentPage * PAGE_SIZE, visibleEvents.length)} de {visibleEvents.length}</span><div><button disabled={currentPage === 1} onClick={() => setCurrentPage(page => Math.max(1, page - 1))}>Anterior</button><strong>Página {currentPage} de {totalPages}</strong><button disabled={currentPage === totalPages} onClick={() => setCurrentPage(page => Math.min(totalPages, page + 1))}>Siguiente</button></div></div>}
          {visibleEvents.length === 0 && <div className="empty">{section === "dashboard" ? "Todavía no hay transacciones detectadas. Se mostrarán aquí al recuperar el historial o detectar nuevas operaciones." : "Todavía no hay registros clasificados en esta actividad."}</div>}
        </div>
      </section>
      <footer>STARLIGHT CORPORATION <span>·</span> APP 0.4.7 <span>·</span> PROCESAMIENTO LOCAL</footer>
    </>}
  </main>;
}

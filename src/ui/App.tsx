import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { LogicalPosition, LogicalSize } from "@tauri-apps/api/dpi";
import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { parseCommerceLine, ACTIVITY_CATEGORIES, type ActivityCategory, type CommerceEvent } from "../domain/commerce";
import { UpdateNotice } from "./UpdateNotice";

type LogLinePayload = { line: string; line_number: number };
type VerifiedCommercePayload = { line: string; line_number: number; location: string | null };
type MonitorStatus = { running: boolean; watching: boolean; path: string };
type GameMetadata = { gameVersion?: string | null; game_version?: string | null; username?: string | null };
type Section = "dashboard" | ActivityCategory | "ajustes";
type TrackedCommerceEvent = CommerceEvent & { capturedAt?: number; verified?: boolean };
const DEFAULT_LOG_PATH = "C:\\Program Files\\Roberts Space Industries\\StarCitizen\\LIVE\\Game.log";
const HISTORY_KEY = "starlight.commerceHistory";
const IMPORTED_EVENTS_KEY = "starlight.importedCommerceEvents";
const OVERLAY_SETTINGS_KEY = "starlight.overlaySettings";
type OverlaySettings = { enabled: boolean; startWithGame: boolean; hotkey: string; opacity: number; position: "top" | "bottom" | "left" | "right" };
const CATEGORIES = ACTIVITY_CATEGORIES.filter(item => item.value !== "sin_clasificar");

export function App() { return new URLSearchParams(window.location.search).get("overlay") === "1" ? <OverlayWindow /> : <MainApp />; }
async function ensureOverlayWindow() {
  await invoke("show_overlay");
}
function describeOverlayError(reason: unknown): string {
  if (typeof reason === "string") return reason;
  if (reason && typeof reason === "object") {
    const value = reason as { message?: unknown; error?: unknown; code?: unknown };
    const detail = value.message ?? value.error ?? value.code;
    if (typeof detail === "string") return detail;
    try { return JSON.stringify(reason); } catch { return "Error desconocido al crear la ventana"; }
  }
  return String(reason);
}

function OverlayWindow() {
  const [menu, setMenu] = useState(false);
  const [position, setPosition] = useState<"top" | "bottom" | "left" | "right">("top");
  const [opacity, setOpacity] = useState(85);
  useEffect(() => {
    document.documentElement.classList.add("starlight-overlay-document");
    document.body.classList.add("starlight-overlay-document");
    try { const saved = JSON.parse(localStorage.getItem(OVERLAY_SETTINGS_KEY) ?? "{}"); setPosition(saved.position ?? "top"); setOpacity(saved.opacity ?? 85); } catch {}
    return () => { document.documentElement.classList.remove("starlight-overlay-document"); document.body.classList.remove("starlight-overlay-document"); };
  }, []);
  useEffect(() => {
    const current = getCurrentWindow(), vertical = position === "left" || position === "right";
    const width = vertical ? 92 : 720, height = vertical ? 390 : 82;
    const x = position === "left" ? 18 : position === "right" ? Math.max(0, window.screen.availWidth - width - 18) : Math.round((window.screen.availWidth - width) / 2);
    const y = position === "top" ? 22 : position === "bottom" ? Math.max(0, window.screen.availHeight - height - 42) : Math.round((window.screen.availHeight - height) / 2);
    void current.setSize(new LogicalSize(width, height)); void current.setPosition(new LogicalPosition(x, y));
    try { localStorage.setItem(OVERLAY_SETTINGS_KEY, JSON.stringify({ ...JSON.parse(localStorage.getItem(OVERLAY_SETTINGS_KEY) ?? "{}"), position, opacity })); } catch {}
  }, [position, opacity]);
  return <main className={"starlight-overlay-root overlay-" + position} style={{ opacity: opacity / 100 }}>
    <div className="starlight-overlay-bar"><div className="overlay-brand"><b>S</b><span><strong>STARLIGHT</strong><small>CORPORATION</small></span></div><i/><span className="overlay-readout"><small>UEC</small><strong>—</strong></span><span className="overlay-readout"><small>TELEMETRÍA</small><strong>ESPERANDO JUEGO</strong></span><button type="button" className="overlay-gear" onClick={() => setMenu(value => !value)}>⚙</button></div>
    {menu && <div className="starlight-overlay-menu"><strong>AJUSTES DEL OVERLAY</strong><span>POSICIÓN</span><div>{(["top","bottom","left","right"] as const).map(item => <button type="button" className={position === item ? "active" : ""} key={item} onClick={() => setPosition(item)}>{item === "top" ? "ARRIBA" : item === "bottom" ? "ABAJO" : item === "left" ? "IZQUIERDA" : "DERECHA"}</button>)}</div><label>OPACIDAD · {opacity}%<input type="range" min="25" max="100" step="5" value={opacity} onChange={event => setOpacity(Number(event.target.value))}/></label><button type="button" onClick={() => setMenu(false)}>CERRAR</button></div>}
  </main>;
}
function MainApp() {
  const [section, setSection] = useState<Section>("dashboard");
  const [webActive, setWebActive] = useState(false);
  const [startupReady, setStartupReady] = useState(false);
  const [startupVisible, setStartupVisible] = useState(true);
  const [startupClosing, setStartupClosing] = useState(false);
  const [navExpanded, setNavExpanded] = useState(false);
  const [logPath, setLogPath] = useState(DEFAULT_LOG_PATH);
  const [overlaySettings, setOverlaySettings] = useState<OverlaySettings>(() => {
    const defaults: OverlaySettings = { enabled: false, startWithGame: false, hotkey: "F10", opacity: 85, position: "top" };
    try { return { ...defaults, ...(JSON.parse(localStorage.getItem(OVERLAY_SETTINGS_KEY) ?? "{}") as Partial<OverlaySettings>) }; }
    catch { return defaults; }
  });
  const [watching, setWatching] = useState(false);
  const [gameDetected, setGameDetected] = useState(false);
  const overlayAutoOpened = useRef(false);
  const [overlayStatus, setOverlayStatus] = useState("Overlay cerrado");
  const [overlayError, setOverlayError] = useState("");
  const [shortcutStatus, setShortcutStatus] = useState("Registrando atajo…");
  const previousGameDetected = useRef(false);
  const [monitorMessage, setMonitorMessage] = useState("");
  const [error, setError] = useState("");
  const [telemetryPassphrase, setTelemetryPassphrase] = useState("");
  const [telemetryConfigured, setTelemetryConfigured] = useState(false);
  const [telemetryMessage, setTelemetryMessage] = useState("Esperando conexión con Star Citizen…");
  const [companionLinked, setCompanionLinked] = useState(false);
  const [companionPairing, setCompanionPairing] = useState<{ pairingId: string; userCode: string; pollSecret: string; expiresAt: string } | null>(null);
  const [companionPairingMessage, setCompanionPairingMessage] = useState("");
  const [companionImportSessions, setCompanionImportSessions] = useState<{ id: string; activity_type: string; created_at: string; expires_at: string }[]>([]);
  const [importSelection, setImportSelection] = useState<Record<string, boolean>>({});
  const [importFeedback, setImportFeedback] = useState<{ message: string; section: string } | null>(null);
  const [pendingImportReset, setPendingImportReset] = useState<{ eventId: string; label: string } | null>(null);
  const [importedEventIds, setImportedEventIds] = useState<string[]>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(IMPORTED_EVENTS_KEY) ?? "[]");
      return Array.isArray(saved) ? saved.filter((id): id is string => typeof id === "string") : [];
    } catch { return []; }
  });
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
  useEffect(() => { localStorage.setItem(OVERLAY_SETTINGS_KEY, JSON.stringify(overlaySettings)); }, [overlaySettings]);
  useEffect(() => {
    let active = true;
    setShortcutStatus("Registrando " + overlaySettings.hotkey + "…");
    void invoke("set_overlay_shortcut", { shortcut: overlaySettings.hotkey }).then(() => {
      if (active) { setShortcutStatus(overlaySettings.hotkey + " registrado"); setOverlayError(""); }
    }).catch(reason => {
      if (active) { setShortcutStatus("Error al registrar " + overlaySettings.hotkey); setOverlayError(describeOverlayError(reason)); }
    });
    return () => { active = false; };
  }, [overlaySettings.hotkey]);

  useEffect(() => {
    let active = true;
    let dispose: (() => void) | undefined;
    void listen<{ visible?: boolean; message?: string; error?: string }>("overlay-status", ({ payload }) => {
      if (!active) return;
      if (payload.error) { setOverlayError(payload.error); setOverlayStatus("Error al mostrar el overlay"); }
      else { setOverlayError(""); setOverlayStatus(payload.message ?? (payload.visible ? "Overlay visible" : "Overlay cerrado")); }
    }).then(unlisten => { if (active) dispose = unlisten; else unlisten(); });
    return () => { active = false; dispose?.(); };
  }, []);

  useEffect(() => {
    let active = true;
    const check = async () => {
      try {
        const detected = await invoke<boolean>("is_star_citizen_running");
        if (!active) return;
        setGameDetected(detected);
        const wasDetected = previousGameDetected.current;
        previousGameDetected.current = detected;
        const shouldRun = overlaySettings.enabled || overlaySettings.startWithGame;
        if (detected && shouldRun && !overlayAutoOpened.current) {
          overlayAutoOpened.current = true;
          setOverlayStatus("StarCitizen.exe detectado · abriendo overlay…");
          try { await invoke("show_overlay"); setOverlayStatus("Overlay visible · Star Citizen activo"); setOverlayError(""); }
          catch (reason) { overlayAutoOpened.current = false; setOverlayStatus("Error al abrir overlay"); setOverlayError(describeOverlayError(reason)); }
        } else if (!detected && wasDetected) {
          overlayAutoOpened.current = false;
          try { await invoke("hide_overlay"); setOverlayStatus(shouldRun ? "Esperando StarCitizen.exe" : "Overlay cerrado"); }
          catch (reason) { setOverlayStatus("Error al ocultar overlay"); setOverlayError(describeOverlayError(reason)); }
        } else if (!detected && !shouldRun) {
          setOverlayStatus("Overlay desactivado · esperando juego");
        } else if (!detected && shouldRun) {
          setOverlayStatus("Activado · esperando StarCitizen.exe");
        }
      } catch (reason) {
        if (active) { setGameDetected(false); previousGameDetected.current = false; setOverlayStatus("No se pudo comprobar StarCitizen.exe"); setOverlayError(describeOverlayError(reason)); }
      }
    };
    void check();
    const timer = window.setInterval(() => { void check(); }, 2500);
    return () => { active = false; window.clearInterval(timer); };
  }, [overlaySettings.enabled, overlaySettings.startWithGame]);

  useEffect(() => {
    // Mantener la intro completamente visible durante 6 segundos desde el montaje.
    // Después iniciar el desvanecimiento y desmontarla al terminar la transición.
    const closeTimer = window.setTimeout(() => setStartupClosing(true), 6000);
    const unmountTimer = window.setTimeout(() => setStartupVisible(false), 7000);
    return () => {
      window.clearTimeout(closeTimer);
      window.clearTimeout(unmountTimer);
    };
  }, []);
  useEffect(() => { localStorage.setItem(IMPORTED_EVENTS_KEY, JSON.stringify(importedEventIds)); }, [importedEventIds]);
  useEffect(() => {
    if (!importFeedback) return;
    const timeout = window.setTimeout(() => setImportFeedback(null), 6000);
    return () => window.clearTimeout(timeout);
  }, [importFeedback]);

  useEffect(() => {
    let active = true;
    void invoke<boolean>("get_companion_linked").then(linked => {
      if (active) setCompanionLinked(linked);
    }).catch(() => {
      if (active) setCompanionLinked(false);
    });
    void invoke<boolean>("get_telemetry_configured").then(configured => {
      if (active) {
        setTelemetryConfigured(configured);
        if (!configured) setTelemetryMessage("Esperando conexión con Star Citizen…");
      }
    }).catch(() => {});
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
      } finally {
        if (active) setStartupReady(true);
      }
    })();
    return () => {
      active = false;
      unlisten.forEach(fn => fn());
    };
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
    if (!companionLinked) {
      setCompanionImportSessions([]);
      void invoke("stop_companion_notification_listener");
      return;
    }
    let active = true;
    let unlisten: (() => void) | undefined;
    void listen("companion-import-requested", async () => {
      try {
        const sessions = await invoke<{ id: string; activity_type: string; created_at: string; expires_at: string }[]>("get_companion_pending_imports");
        if (active) setCompanionImportSessions(sessions);
      } catch {
        if (active) setCompanionLinked(false);
      }
    }).then(dispose => {
      if (active) {
        unlisten = dispose;
        void invoke("start_companion_notification_listener").catch(reason => {
          if (active) setCompanionPairingMessage(String(reason));
        });
      } else dispose();
    });
    return () => {
      active = false;
      unlisten?.();
      void invoke("stop_companion_notification_listener");
    };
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

  async function sendCompanionImport(sessionId: string) {
    const sessionType = companionImportSessions.find(session => session.id === sessionId)?.activity_type;
    const selectedIds = Object.entries(importSelection).filter(([, selected]) => selected).map(([id]) => id);
    const selectedEvents = events.filter(event => selectedIds.includes(event.id) && !importedEventIds.includes(event.id) && (sessionType === "commerce" || event.kind === "sell"));
    if (!selectedEvents.length) {
      setImportFeedback({ message: "Selecciona al menos una transacción para compartir.", section });
      return;
    }
    const records = selectedEvents.map(event => ({
      id: event.id,
      timestamp: event.timestamp,
      kind: event.kind,
      commodityGuid: event.commodityGuid ?? null,
      commodityName: commodityNames[event.commodityGuid ?? ""]?.trim() || event.commodityName || null,
      scu: event.scu,
      amountUec: event.amountUec === null ? null : Math.round(event.amountUec),
      location: event.location ?? event.terminalId ?? null,
      verified: event.verified === true,
      gameVersion: metadata.gameVersion ?? metadata.game_version ?? null
    }));
    try {
      await invoke("complete_companion_import_session", { sessionId, records });
      setImportedEventIds(current => [...new Set([...current, ...selectedEvents.map(event => event.id)])]);
      setCompanionImportSessions(current => current.filter(session => session.id !== sessionId));
      setImportSelection({});
      setImportFeedback({ message: records.length + " transacciones enviadas correctamente a la web.", section });
    } catch (reason) {
      setImportFeedback({ message: "No se pudo enviar la selección: " + String(reason), section });
    }
  }

  async function rejectCompanionImport(sessionId: string) {
    try {
      await invoke("reject_companion_import_session", { sessionId });
      setCompanionImportSessions(current => current.filter(session => session.id !== sessionId));
      setImportSelection({});
    } catch (reason) {
      setImportFeedback({ message: "No se pudo rechazar la solicitud: " + String(reason), section });
    }
  }

  const sourceEvents = useMemo(
    () => [...events].sort((left, right) => (right.timestamp ?? "").localeCompare(left.timestamp ?? "")),
    [events]
  );

  // La API usa claves técnicas; la navegación de la aplicación usa las categorías visibles en español.
  const companionSectionByActivity: Record<string, ActivityCategory> = {
    commerce: "comercio",
    terrestrial_mining: "mineria_terrestre",
    space_mining: "mineria_espacial",
    salvaging: "salvamento"
  };
  // Una solicitud solo se atiende dentro de la pestaña del módulo que la originó.
  const currentImportSession = section === "dashboard" || section === "ajustes"
    ? null
    : companionImportSessions.find(session => companionSectionByActivity[session.activity_type] === section) ?? null;

  // Las pestañas de actividad conservan siempre su clasificación; una solicitud no amplía el listado al Dashboard.
  const visibleEvents = useMemo(() => {
    if (section === "dashboard" || section === "ajustes") return sourceEvents;
    return sourceEvents.filter(event => event.activityCategory === section);
  }, [sourceEvents, section]);
  const importableEvents = useMemo(() => {
    if (!currentImportSession) return [];
    return visibleEvents.filter(event => currentImportSession.activity_type === "commerce" || event.kind === "sell");
  }, [visibleEvents, currentImportSession, importedEventIds]);
  const pendingImportEvents = importableEvents.filter(event => !importedEventIds.includes(event.id));

  const totalPages = Math.max(1, Math.ceil(visibleEvents.length / PAGE_SIZE));
  const pageEvents = visibleEvents.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE);

  useEffect(() => { setCurrentPage(1); }, [section]);
  useEffect(() => { if (currentPage > totalPages) setCurrentPage(totalPages); }, [currentPage, totalPages]);

  const purchases = sourceEvents.filter(event => event.kind === "buy").reduce((sum, event) => sum + (event.amountUec ?? 0), 0);
  const sales = sourceEvents.filter(event => event.kind === "sell").reduce((sum, event) => sum + (event.amountUec ?? 0), 0);
  const benefit = sales - purchases;
  const categoryLabels: Record<string, string> = { commerce: "COMERCIO", terrestrial_mining: "MINERÍA TERRESTRE", space_mining: "MINERÍA ESPACIAL", salvaging: "SALVAMENTO" };
  const format = (value: number | null) => value === null ? "—" : new Intl.NumberFormat("de-DE", { useGrouping: true, maximumFractionDigits: 2 }).format(value);
  const formatUec = (value: number | null) => value === null ? "—" : new Intl.NumberFormat("de-DE", { useGrouping: true, maximumFractionDigits: 0 }).format(Math.round(value));
  const formatTimestamp = (value: string | null) => {
    if (!value) return "—";
    const normalized = value.includes("T") ? value : value.replace(" ", "T") + ":00Z";
    const date = new Date(normalized.endsWith("Z") || /[+-]\d{2}:?\d{2}$/.test(normalized) ? normalized : normalized + "Z");
    if (Number.isNaN(date.getTime())) return value;
    return new Intl.DateTimeFormat("es-ES", { timeZone: "Europe/Madrid", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(date);
  };

  function updateCategory(eventId: string, category: ActivityCategory) {
    const existing = events.find(event => event.id === eventId);
    if (importedEventIds.includes(eventId) && existing?.activityCategory && existing.activityCategory !== "sin_clasificar") return;
    setEvents(current => current.map(event => event.id === eventId ? { ...event, activityCategory: category } : event));
  }

  function resetImportedEvent(eventId: string) {
    const event = events.find(item => item.id === eventId);
    if (!event || !importedEventIds.includes(eventId)) return;
    setPendingImportReset({ eventId, label: event.commodityName || event.id });
  }

  function confirmImportedEventReset() {
    if (!pendingImportReset) return;
    const { eventId } = pendingImportReset;
    setImportedEventIds(current => current.filter(id => id !== eventId));
    setImportSelection(current => { const next = { ...current }; delete next[eventId]; return next; });
    setImportFeedback({ message: "Estado de importación restablecido. La transacción vuelve a estar disponible para enviar.", section });
    setPendingImportReset(null);
  }

  async function choosePath() {
    setError("");
    try {
      const selected = await open({ multiple: false, directory: false, title: "Seleccionar Game.log", filters: [{ name: "Game.log", extensions: ["log"] }] });
      if (typeof selected !== "string") return;
      const status = await invoke<MonitorStatus>("set_log_path", { path: selected });
      setLogPath(status.path);
      setWatching(status.watching);
      setMonitorMessage(status.watching ? "Game.log detectado." : "Esperando Game.log.");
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
      setTelemetryConfigured(true);
      setTelemetryPassphrase("");
      setTelemetryMessage("Esperando conexión con Star Citizen…");
    } catch (reason) { setError(String(reason)); }
  }

  async function openStarlightWeb() {
    setNavExpanded(false);
    try {
      await invoke("show_starlight_web");
      setWebActive(true);
    } catch (reason) {
      setError("No se pudo abrir Starlight Corporation: " + String(reason));
    }
  }

  async function openCompanionApp() {
    try {
      await invoke("hide_starlight_web");
      setWebActive(false);
      setSection("dashboard");
      setNavExpanded(false);
    } catch (reason) {
      setError("No se pudo volver a Starlight App: " + String(reason));
    }
  }

  const navItems: { value: Section; label: string }[] = [
    { value: "dashboard", label: "DASHBOARD" },
    ...CATEGORIES.map(category => ({ value: category.value as Section, label: category.label.toUpperCase() })),
  ];

  return <main className={`shell${webActive ? " web-active" : ""}`}>
    <div className={`orbital-switch ${navExpanded ? "is-open" : ""}`} onMouseEnter={() => setNavExpanded(true)} onMouseLeave={() => setNavExpanded(false)}>
      <div className="orbital-switch-panel">
        <button type="button" className={`orbital-action orbital-web${webActive ? " is-current" : ""}`} onClick={openStarlightWeb} aria-current={webActive ? "page" : undefined}><span className="orbital-action-label">WEB</span></button>
        <span className="orbital-divider" aria-hidden="true" />
        <button type="button" className={`orbital-action orbital-app${!webActive ? " is-current" : ""}`} onClick={openCompanionApp} aria-current={!webActive ? "page" : undefined}><span className="orbital-action-label">APP</span></button>
      </div>
      <button type="button" className="orbital-reveal" aria-label={navExpanded ? "Ocultar selector WEB y APP" : "Mostrar selector WEB y APP"} aria-expanded={navExpanded} onClick={() => setNavExpanded(value => !value)}><span /><span /><span /></button>
    </div>
    <header className="topbar">
      <img className="brand-logo" src="/brand/starlight-startup-shield.png?v=20261231" alt="Emblema metálico de Starlight Corporation" />
      <div className="brand-copy"><h1><span>STARLIGHT</span><strong>CORPORATION</strong><em>APP</em></h1></div>
      <nav className="main-nav" aria-label="Navegación principal">
        {navItems.map(item => <button key={item.value} className={section === item.value ? "active" : ""} onClick={() => setSection(item.value)}>{item.label}</button>)}
      </nav>
      <button className="settings-trigger" onClick={() => setSection("ajustes")} aria-label="Ajustes" title="Ajustes">⚙</button>
    </header>

    {section === "ajustes" ? <section className="settings-panel settings-only">
      <div className="settings-heading"><h2>AJUSTES</h2><button className="settings-close" onClick={() => setSection("dashboard")} aria-label="Cerrar ajustes">×</button></div>
      <div className="settings-grid">
      <div className="settings-section">
        <h3>MONITOR DE GAME.LOG</h3>
        <p>Estado: <strong className={watching ? "green" : "amber"}>{monitorMessage || (watching ? "Game.log detectado" : "Esperando Game.log")}</strong></p>
        <p>Al iniciar, recupera las compras y ventas de todas las sesiones de hoy desde LIVE\\logbackups y el Game.log activo. Después continúa leyendo el archivo activo en tiempo real.</p>
        <div className="pathbar"><input aria-label="Ruta de Game.log" value={logPath} readOnly spellCheck={false}/><button className="secondary-action" onClick={choosePath}>CAMBIAR RUTA…</button></div>
      </div>
      <div className="settings-section">
        <h3>TELEMETRÍA DE STAR CITIZEN</h3>
        <p>Activa Game Telemetry en Opciones → Comms, FOIP, VR & Head Tracking y pega aquí la contraseña que muestra el juego. No actives Game Telemetry Actions.</p>
        <div className="pathbar"><input aria-label="Contraseña de telemetría" type="password" autoComplete="off" value={telemetryPassphrase} onChange={event => setTelemetryPassphrase(event.target.value)} placeholder="Contraseña de Game Telemetry"/><button onClick={saveTelemetry}>Guardar contraseña</button></div>
        <div className="telemetry-status-list">
          <p className={`telemetry-connection-status ${telemetryConfigured ? "is-connected" : "is-waiting"}`} role="status"><span className="telemetry-connection-dot" />{telemetryConfigured ? "Contraseña guardada" : "Contraseña no guardada"}</p>
          <p className={`telemetry-connection-status ${telemetryMessage.toLowerCase().includes("establecida") || telemetryMessage.toLowerCase().includes("conectada") ? "is-connected" : "is-waiting"}`} role="status"><span className="telemetry-connection-dot" />{telemetryMessage}</p>
        </div>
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
      <div className="settings-section overlay-settings-section">
        <div className="overlay-settings-heading"><div><h3>OVERLAY DE STAR CITIZEN</h3><p>Barra flotante transparente; la posición y opacidad se ajustarán desde su icono de configuración.</p></div><span className="overlay-prepared-tag">OVERLAY NATIVO</span></div>
        <div className="overlay-game-detection" role="status"><span className={gameDetected ? "is-detected" : "is-waiting"} /><div><strong>{gameDetected ? "StarCitizen.exe detectado" : "Esperando StarCitizen.exe"}</strong><small>{gameDetected ? "El proceso del juego está activo." : "Comprobación automática del ejecutable."}</small></div></div>
        <div className="overlay-settings-controls">
          <label className="overlay-toggle-row"><span><strong>Activar overlay</strong><small>Permitir que aparezca únicamente cuando StarCitizen.exe esté ejecutándose.</small></span><input type="checkbox" checked={overlaySettings.enabled} onChange={event => { const enabled = event.target.checked; setOverlaySettings(current => ({ ...current, enabled })); setOverlayError(""); if (!enabled) { overlayAutoOpened.current = false; void invoke("hide_overlay").then(() => setOverlayStatus("Overlay desactivado")); } else if (gameDetected) { overlayAutoOpened.current = true; void invoke("show_overlay").then(() => setOverlayStatus("Overlay visible · Star Citizen activo")).catch(reason => { overlayAutoOpened.current = false; setOverlayStatus("Error al abrir overlay"); setOverlayError(describeOverlayError(reason)); }); } else { setOverlayStatus("Activado · esperando StarCitizen.exe"); } }} /></label>
          <label className="overlay-toggle-row"><span><strong>Iniciar con Star Citizen</strong><small>Abrir el overlay automáticamente al detectar StarCitizen.exe.</small></span><input type="checkbox" checked={overlaySettings.startWithGame} onChange={event => setOverlaySettings(current => ({ ...current, startWithGame: event.target.checked }))} /></label>
          <label className="overlay-field"><span>ATAJO PARA MOSTRAR / OCULTAR</span><select value={overlaySettings.hotkey} onChange={event => setOverlaySettings(current => ({ ...current, hotkey: event.target.value }))}><option>F8</option><option>F9</option><option>F10</option><option>F11</option><option>F12</option><option>Insert</option><option>Home</option></select></label>
          <div className="overlay-runtime-status"><div><span className={overlayStatus === "Overlay visible" ? "status-ok" : overlayError ? "status-error" : "status-idle"} /> <strong>{overlayStatus}</strong></div><small>Atajo: {shortcutStatus}</small>{overlayError && <p>{overlayError}</p>}</div>
        </div>
        <p className="overlay-settings-footnote">El overlay permanece cerrado fuera del juego. La detección de StarCitizen.exe controla su apertura y cierre.</p>
      </div>
      <div className="settings-section"><h3>ACTUALIZACIONES</h3><p>La comprobación e instalación permanecerán desactivadas hasta configurar el servidor y las claves de firma.</p><UpdateNotice/></div>
      </div>
      {error && <div className="error">{error}</div>}
    </section> : <>
      <section className="dashboard-summary">
        <div className="summary-item"><label>VERSIÓN DEL JUEGO</label><strong>{metadata.gameVersion ?? "—"}</strong></div>
        <div className="summary-item"><label>USUARIO</label><strong>{metadata.username ?? "—"}</strong></div>
        <div className="summary-item"><label>COMPRAS</label><strong className="red">{formatUec(purchases)} <small>UEC</small></strong></div>
        <div className="summary-item"><label>VENTAS</label><strong className="green">{formatUec(sales)} <small>UEC</small></strong></div>
        <div className="summary-item"><label>BENEFICIO</label><strong className={benefit >= 0 ? "green" : "red"}>{formatUec(benefit)} <small>UEC</small></strong></div>
        <div className="summary-item"><label>SALDO ACTUAL</label><strong>{formatUec(balance)} <small>UEC</small></strong></div>
      </section>
      {section === "dashboard" && <section className="intro"><span className="eyebrow">CENTRO DE ACTIVIDAD</span><h2>Actividad reciente</h2><p>Todas las transacciones detectadas en Game.log. Clasifica cada registro desde el desplegable solo si quieres compartirlo en una actividad.</p></section>}
      {section !== "dashboard" && <section className="intro section-intro"><span className="eyebrow">ACTIVIDAD CLASIFICADA</span><h2>{navItems.find(item => item.value === section)?.label}</h2><p>Registros asignados a esta actividad.</p></section>}
      <section className="panel activity-panel">
        <div className="panel-heading">
          <div><h3>{section === "dashboard" ? "TRANSACCIONES DETECTADAS" : "REGISTROS DE ACTIVIDAD"}</h3><p>Historial local · últimos 7 días</p>

          </div>
          <div className="panel-heading-actions">
            {currentImportSession && <div className="companion-inline-actions">
              <span>{importableEvents.filter(event => importSelection[event.id] && !importedEventIds.includes(event.id)).length} seleccionadas</span>
              <button type="button" className="companion-secondary" onClick={()=>rejectCompanionImport(currentImportSession.id)}>RECHAZAR</button>
              <button type="button" className="companion-primary" disabled={!pendingImportEvents.some(event => importSelection[event.id])} onClick={()=>sendCompanionImport(currentImportSession.id)}>ENVIAR SELECCIÓN</button>
            </div>}
                <div className={`game-log-status ${watching ? "is-detected" : "is-waiting"}`} role="status" aria-label={watching ? "Game.log activo" : "Game.log en espera"}>
              <span className="game-log-status-dot" aria-hidden="true" />
              <span>GAME.LOG</span>
            </div>
          </div>
        </div>
        {importFeedback?.section === section && <div className={`companion-inline-feedback ${importFeedback.message.startsWith("No se pudo") ? "is-error" : "is-success"}`} role="status" aria-live="polite">{importFeedback.message.startsWith("No se pudo") ? "!" : "✓"} {importFeedback.message}</div>}
        {currentImportSession && <div className="companion-inline-request" role="status"><span className="companion-request-icon" aria-hidden="true">⇄</span><div><strong>SOLICITUD DE IMPORTACIÓN · {categoryLabels[currentImportSession.activity_type] ?? "ACTIVIDAD"}</strong><span>Selecciona las transacciones que quieres enviar a la web.</span><small>{pendingImportEvents.length} pendientes · {importableEvents.length - pendingImportEvents.length} ya importadas</small></div></div>}
        <div className="table-wrap"><table><thead><tr><th className="center-column">FECHA · HORA</th><th className="center-column">TIPO</th><th className="center-column">LUGAR</th><th className="center-column">MERCANCÍA</th><th className="numeric-column">CANTIDAD</th><th className="numeric-column">PRECIO POR SCU</th><th className="numeric-column">TOTAL UEC</th>{section === "dashboard" && <th className="center-column">CATEGORÍA</th>}<th className="imported-column">IMPORTADO</th>{currentImportSession && <th>IMPORTAR</th>}</tr></thead>
          <tbody>{pageEvents.map(event => <tr key={event.id}>
            <td className="timestamp-cell center-column"><span className="verification-state" title={event.verified ? "Transacción verificada mediante telemetría" : "Transacción detectada, sin verificación de telemetría"} aria-label={event.verified ? "Verificada" : "Sin verificar"}><span className={`verification-dot ${event.verified ? "is-verified" : "is-unverified"}`} aria-hidden="true" /></span>{formatTimestamp(event.timestamp)}</td>
            <td className="center-column"><span className={event.kind === "buy" ? "tag buy" : "tag sell"}>{event.kind === "buy" ? "COMPRA" : "VENTA"}</span></td>
            <td className="center-column">{event.location ?? event.terminalId ?? "—"}</td>
            <td className="commodity-cell center-column">{event.commodityGuid ? <>{commodityNames[event.commodityGuid]?.trim() || event.commodityName || "Mercancía desconocida"}<small className="guid-subline" title={event.commodityGuid}>{event.commodityGuid.slice(0, 8)}</small></> : "—"}</td>
            <td className="numeric-column">{format(event.scu)} <small>SCU</small></td><td className={`numeric-column transaction-value ${event.kind === "buy" ? "is-buy" : "is-sell"}`}>{event.scu && event.amountUec !== null ? formatUec(event.amountUec / event.scu) : "—"} <small>UEC</small></td><td className={`numeric-column transaction-value ${event.kind === "buy" ? "is-buy" : "is-sell"}`}>{formatUec(event.amountUec)} <small>UEC</small></td>
            {section === "dashboard" && <td><select className={`category-select ${importedEventIds.includes(event.id) && event.activityCategory && event.activityCategory !== "sin_clasificar" ? "is-validated" : ""}`} aria-label={`Clasificar transacción ${event.timestamp ?? event.id}`} value={event.activityCategory ?? "sin_clasificar"} disabled={importedEventIds.includes(event.id) && Boolean(event.activityCategory) && event.activityCategory !== "sin_clasificar"} onChange={eventTarget => updateCategory(event.id, eventTarget.target.value as ActivityCategory)}><option value="sin_clasificar">Sin clasificar</option>{CATEGORIES.map(category => <option key={category.value} value={category.value}>{category.label}</option>)}</select></td>}<td className="imported-column"><div className="imported-actions">{importedEventIds.includes(event.id) ? <><span className="imported-check" title="Transacción importada correctamente" aria-label="Importada">✓</span><button type="button" className="import-reset-button" title="Restablecer importación" aria-label="Restablecer importación" onClick={() => resetImportedEvent(event.id)}>↺</button></> : <span className="not-imported" aria-label="No importada">—</span>}</div></td>{currentImportSession && <td className="import-selection-cell">{importableEvents.some(candidate => candidate.id === event.id) ? (importedEventIds.includes(event.id) ? <span className="imported-check" title="Ya importada" aria-label="Ya importada">✓</span> : <input type="checkbox" aria-label={`Importar transacción ${event.timestamp ?? event.id}`} checked={Boolean(importSelection[event.id])} onChange={change => setImportSelection(current => ({...current,[event.id]:change.target.checked}))}/>) : "—"}</td>}
          </tr>)}</tbody></table>
          {visibleEvents.length > 0 && <div className="pagination" aria-label="Paginación del historial"><span>{(currentPage - 1) * PAGE_SIZE + 1}–{Math.min(currentPage * PAGE_SIZE, visibleEvents.length)} de {visibleEvents.length}</span><div><button disabled={currentPage === 1} onClick={() => setCurrentPage(page => Math.max(1, page - 1))}>Anterior</button><strong>Página {currentPage} de {totalPages}</strong><button disabled={currentPage === totalPages} onClick={() => setCurrentPage(page => Math.min(totalPages, page + 1))}>Siguiente</button></div></div>}
          {visibleEvents.length === 0 && <div className="empty">{section === "dashboard" ? "Todavía no hay transacciones detectadas. Se mostrarán aquí al recuperar el historial o detectar nuevas operaciones." : "Todavía no hay registros clasificados en esta actividad."}</div>}
        </div>
      </section>
      <footer>STARLIGHT CORPORATION <span>·</span> APP 0.4.17 <span>·</span> PROCESAMIENTO LOCAL</footer>
    </>}
    {startupVisible && <div className={`startup-intro ${startupClosing ? "is-ready" : ""}`} role="status" aria-label="Iniciando Starlight Corporation">
      <div className="startup-intro-grid" aria-hidden="true" />
      <div className="startup-intro-orbit startup-intro-orbit-one" aria-hidden="true" />
      <div className="startup-intro-orbit startup-intro-orbit-two" aria-hidden="true" />
      <div className="startup-intro-scanline" aria-hidden="true" />
      <div className="startup-intro-content">
        <span className="startup-intro-kicker">STARLIGHT SYSTEMS · INITIALIZATION</span>
        <img className="startup-intro-logo" src="/brand/starlight-startup-shield.png" alt="Starlight Corporation" />
        <div className="startup-intro-progress"><span /></div>
        <span className="startup-intro-status">{startupReady ? "SISTEMA OPERATIVO" : "INICIALIZANDO SISTEMAS"}</span>
      </div>
    </div>}
    {pendingImportReset && <div className="import-reset-overlay" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) setPendingImportReset(null); }}>
      <section className="import-reset-dialog" role="dialog" aria-modal="true" aria-labelledby="import-reset-title" aria-describedby="import-reset-description">
        <div className="import-reset-dialog-mark" aria-hidden="true">↺</div>
        <h2 id="import-reset-title">RESTABLECER IMPORTACIÓN</h2>
        <p id="import-reset-description">¿Quieres restablecer el estado de importación de <strong>{pendingImportReset.label}</strong>? La transacción volverá a estar disponible para enviar y podrás editar su clasificación. No se borrará el historial local ni el registro ya enviado a la web.</p>
        <div className="import-reset-dialog-actions">
          <button type="button" className="import-reset-cancel" onClick={() => setPendingImportReset(null)}>CANCELAR</button>
          <button type="button" className="import-reset-confirm" onClick={confirmImportedEventReset}>CONFIRMAR RESTABLECIMIENTO</button>
        </div>
      </section>
    </div>}
  </main>;
}

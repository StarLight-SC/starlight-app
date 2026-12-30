import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { register, unregister } from "@tauri-apps/plugin-global-shortcut";
import { parseCommerceLine, ACTIVITY_CATEGORIES, type ActivityCategory, type CommerceEvent } from "../domain/commerce";
import { UpdateNotice } from "./UpdateNotice";
import { applyRefinerySnapshot, getRefineryRemainingSeconds, type RefineryActivity } from "../domain/refinery";
import { parseRefineryOcrText, parseRefinerySetupSnapshot, reconcileRefineryOcr } from "../domain/refinery-ocr";

type LogLinePayload = { line: string; line_number: number };
type VerifiedCommercePayload = { line: string; line_number: number; location: string | null };
type MonitorStatus = { running: boolean; watching: boolean; path: string };
type RefineryOcrRegion = { id: string; label: string; x: number; y: number; width: number; height: number };
type RefineryOcrConfig = { enabled: boolean; displayIndex: number; intervalMs: number; shortcut: string; executablePath: string; regions: RefineryOcrRegion[]; confirmedRegions: RefineryOcrRegion[] };
type RefineryOcrCapture = { text: string; imageDataUrl: string; framesCaptured: number; framesRecognized: number; width: number; height: number; capturedAt: string };
type GameMetadata = { gameVersion?: string | null; game_version?: string | null; username?: string | null };
type Section = "dashboard" | ActivityCategory | "ajustes";
type TrackedCommerceEvent = CommerceEvent & { capturedAt?: number; verified?: boolean };
const DEFAULT_LOG_PATH = "C:\\Program Files\\Roberts Space Industries\\StarCitizen\\LIVE\\Game.log";
const HISTORY_KEY = "starlight.commerceHistory";
const IMPORTED_EVENTS_KEY = "starlight.importedCommerceEvents";
const CATEGORIES = ACTIVITY_CATEGORIES.filter(item => item.value !== "sin_clasificar");

function formatRefineryCountdown(totalSeconds: number): string {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remainder = seconds % 60;
  return hours > 0 ? `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(remainder).padStart(2, "0")}` : `${String(minutes).padStart(2, "0")}:${String(remainder).padStart(2, "0")}`;
}

export function App() {
  const [section, setSection] = useState<Section>("dashboard");
  const [logPath, setLogPath] = useState(DEFAULT_LOG_PATH);
  const [watching, setWatching] = useState(false);
  const [monitorMessage, setMonitorMessage] = useState("");
  const [error, setError] = useState("");
  const [telemetryPassphrase, setTelemetryPassphrase] = useState("");
  const [ppOcrShortcut, setPpOcrShortcut] = useState(() => localStorage.getItem("starlight.ppOcrShortcut") ?? "CommandOrControl+Shift+F9");
  const [ppOcrBusy, setPpOcrBusy] = useState(false);
  const [ppOcrStatus, setPpOcrStatus] = useState("Motor PP-OCRv6 Small sin inicializar.");
  const [ppOcrResult, setPpOcrResult] = useState<{text:string;imageDataUrl:string;diagnostics:string;capturedAt:string}|null>(null);
  type PpOcrZone = { id: string; label: string; x: number; y: number; width: number; height: number };
  const [ppOcrZones, setPpOcrZones] = useState<PpOcrZone[]>(() => {
    try { const saved = JSON.parse(localStorage.getItem("starlight.ppOcrZones") ?? "[]"); return Array.isArray(saved) ? saved : []; } catch { return []; }
  });
  const [ppOcrSourceUrl, setPpOcrSourceUrl] = useState("");
  const [ppOcrZoneLabel, setPpOcrZoneLabel] = useState("ZONA 1");
  const [ppOcrZoneStart, setPpOcrZoneStart] = useState<{x:number;y:number}|null>(null);
  const [ppOcrZoneDraft, setPpOcrZoneDraft] = useState<{x:number;y:number;width:number;height:number}|null>(null);
  const [ppOcrZoneResults, setPpOcrZoneResults] = useState<Array<{label:string;text:string}>>([]);

  const [refineryOcrConfig, setRefineryOcrConfig] = useState<RefineryOcrConfig>({ enabled: false, displayIndex: 0, intervalMs: 2500, shortcut: localStorage.getItem("starlight.refineryOcrShortcut") ?? "CommandOrControl+Shift+F8", executablePath: "", regions: [], confirmedRegions: [] });
  const refineryOcrConfigRef = useRef(refineryOcrConfig);
  refineryOcrConfigRef.current = refineryOcrConfig;
  const [refineryOcrStatus, setRefineryOcrStatus] = useState("OCR de refinería desactivado");
  const [refineryQuoteNotice, setRefineryQuoteNotice] = useState("");
  const [refineryQuoteState, setRefineryQuoteState] = useState<{ status: "waiting" | "success" | "error"; message: string }>({ status: "waiting", message: "A la espera de datos de cotización…" });
  const [refineryQueueState, setRefineryQueueState] = useState<{ status: "waiting" | "processing" | "success" | "error"; message: string }>({ status: "waiting", message: "A la espera de detectar la cola de refinado…" });
  const [refineryOcrPreview, setRefineryOcrPreview] = useState("");
  const [refineryOcrCapture, setRefineryOcrCapture] = useState<RefineryOcrCapture | null>(null);
  const [refineryCaptureDiagnostics, setRefineryCaptureDiagnostics] = useState("Sin capturas recientes.");
  const ocrCaptureBusyRef = useRef(false);
  const [ocrFilePreview, setOcrFilePreview] = useState("");
  const [ocrTestSetupPath, setOcrTestSetupPath] = useState("");
  const [ocrTestSetupUrl, setOcrTestSetupUrl] = useState("");
  const [ocrTestConfirmedPath, setOcrTestConfirmedPath] = useState("");
  const [ocrTestConfirmedUrl, setOcrTestConfirmedUrl] = useState("");
  const [ocrEditorImagePath, setOcrEditorImagePath] = useState("");
  const [ocrEditorImageUrl, setOcrEditorImageUrl] = useState("");
  const [ocrConfirmedImagePath, setOcrConfirmedImagePath] = useState("");
  const [ocrConfirmedImageUrl, setOcrConfirmedImageUrl] = useState("");
  const [ocrReferenceView, setOcrReferenceView] = useState<"initial"|"confirmed">("initial");
  const [ocrRegionLabel, setOcrRegionLabel] = useState("TABLA DE MATERIALES");
  const [ocrRegionStart, setOcrRegionStart] = useState<{x:number;y:number}|null>(null);
  const [ocrRegionDraft, setOcrRegionDraft] = useState<{x:number;y:number;width:number;height:number}|null>(null);
  const [ocrFileName, setOcrFileName] = useState("");
  const [ocrFileStatus, setOcrFileStatus] = useState("Carga la captura 1 de configuración y la captura 2 de cola confirmada para iniciar la prueba.");
  const [gameWindowStatus, setGameWindowStatus] = useState("Buscando StarCitizen.exe…");
  const [refineryClock, setRefineryClock] = useState(Date.now());
  const [refineryActivity, setRefineryActivity] = useState<RefineryActivity | null>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem("starlight.refineryActivity") ?? "null") as (RefineryActivity & { queues: Array<RefineryActivity["queues"][number] & { rawOcrText?: string }> }) | null;
      return saved ? {
        ...saved,
        queues: saved.queues.map(queue => {
          const legacyQueue = queue as typeof queue & { rawOcrText?: string };
          const { rawOcrText: _raw, ...cleanQueue } = legacyQueue;
          return cleanQueue;
        })
      } : null;
    } catch { return null; }
  });
  const refineryActivityRef = useRef(refineryActivity);
  refineryActivityRef.current = refineryActivity;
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
  useEffect(() => { localStorage.setItem(IMPORTED_EVENTS_KEY, JSON.stringify(importedEventIds)); }, [importedEventIds]);
  useEffect(() => { localStorage.setItem("starlight.refineryActivity", JSON.stringify(refineryActivity)); }, [refineryActivity]);
  useEffect(() => {
    const timer = window.setInterval(() => setRefineryClock(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, []);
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
    void invoke<RefineryOcrConfig>("get_refinery_ocr_config").then(config => {
      if (active) setRefineryOcrConfig(current => ({ ...config, regions: config.regions ?? [], confirmedRegions: config.confirmedRegions ?? [], shortcut: localStorage.getItem("starlight.refineryOcrShortcut") ?? current.shortcut }));
    }).catch(() => {});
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
    const pendingRefineryQueueTimers = new Map<string, number>();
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
        unlisten.push(await listen<string>("refinery-ocr-status", ({ payload }) => { if (active) setRefineryOcrStatus(payload); }));
        unlisten.push(await listen<RefineryOcrCapture>("refinery-ocr-capture", ({ payload }) => {
          if (!active) return;
          setRefineryOcrCapture(payload);
          setRefineryOcrPreview(payload.text.slice(0, 4000));
          setRefineryCaptureDiagnostics(`CAPTURA CORRECTA · ${payload.framesRecognized}/${payload.framesCaptured} fotogramas reconocidos · ${payload.width}×${payload.height}.`);
        }));
        unlisten.push(await listen<string>("refinery-ocr-text", ({ payload }) => {
          if (!active) return;

          // Cada cotización válida se conserva en una bandeja temporal.
          // Las capturas repetidas de la misma pantalla se deduplican; una nueva
          // cotización distinta nunca sobrescribe las anteriores.
          const setup = parseRefinerySetupSnapshot(payload);
          const snapshotsKey = "starlight.refinerySetupSnapshots";
          if (setup) {
            const identifiedSetup = { ...setup, operationId: setup.operationId ?? `REF-OP-${crypto.randomUUID()}` };
            const complete = Boolean(
              identifiedSetup.totalCostUec !== null &&
              Number.isFinite(identifiedSetup.totalCostUec) &&
              identifiedSetup.materials.length > 0 &&
              identifiedSetup.materials.every(item => item.material.trim() && (item.qualityBreakdown?.length
                ? item.qualityBreakdown.every(grade => grade.quality != null && grade.quantityCscu != null)
                : item.quality != null && item.quantityCscu != null))
            );
            if (!complete) {
              const message = "No se pudo guardar la cotización: faltan datos obligatorios.";
              setRefineryQuoteState({ status: "error", message });
              setRefineryOcrStatus(`ERROR: ${message}`);
              return;
            }
            let snapshots: ReturnType<typeof parseRefinerySetupSnapshot>[] = [];
            try {
              const stored = JSON.parse(localStorage.getItem(snapshotsKey) ?? "[]");
              if (Array.isArray(stored)) snapshots = stored.filter((item): item is NonNullable<typeof item> => Boolean(item && typeof item === "object"));
            } catch { snapshots = []; }
            const signature = (item: NonNullable<typeof setup>) => JSON.stringify({
              location: item.location, selectedShip: item.selectedShip, method: item.method,
              totalCostUec: item.totalCostUec,
              materials: item.materials.map(material => ({
                material: material.material,
                grades: material.qualityBreakdown ?? [{ quality: material.quality, quantityCscu: material.quantityCscu }]
              }))
            });
            if (!snapshots.some(item => item && signature(item) === signature(identifiedSetup))) {
              snapshots.push(identifiedSetup);
              // Retain a bounded history so periodic OCR cannot overwrite the
              // quote needed by a later confirmed queue.
              snapshots = snapshots.slice(-20);
              localStorage.setItem(snapshotsKey, JSON.stringify(snapshots));
            }
            setRefineryQuoteNotice(`✓ Cotización guardada correctamente · ${snapshots.length} pendiente(s) de confirmar.`);
            setRefineryQuoteState({ status: "success", message: "Cotización guardada correctamente." });
            setRefineryOcrStatus(`Cotización guardada temporalmente · ${snapshots.length} snapshot(s) pendientes de confirmar.`);
            return;
          }

          const observation = parseRefineryOcrText(payload);
          if (!observation) {
            const normalizedText = payload.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLocaleUpperCase();
            const isProcessingScreen = normalizedText.includes("PROCESANDO") ||
              normalizedText.includes("PROCESSING") ||
              normalizedText.includes("TIEMPO RESTANTE") ||
              normalizedText.includes("TIME REMAINING") ||
              normalizedText.includes("MATERIALES PRODUCIDOS") ||
              normalizedText.includes("PRODUCED MATERIALS");
            if (isProcessingScreen) {
              setRefineryQueueState({ status: "error", message: "No se pudieron leer o validar los datos de la cola." });
            } else if (normalizedText.includes("SELECCION DE MATERIALES") || normalizedText.includes("SISTEMA DE REFINERIA") || normalizedText.includes("REFINERY SYSTEM")) {
              setRefineryQuoteState({ status: "error", message: "No se pudo leer o guardar la cotización: datos incompletos o no reconocidos." });
            }
            return;
          }
          setRefineryQueueState({ status: "processing", message: `Cola ${observation.workOrderNumber} detectada · procesando datos OCR…` });

          // La captura y el OCR ya han terminado antes de emitir este evento.
          // Esperamos 3 segundos antes de consolidar la orden para dar margen a
          // que lleguen lecturas adicionales y evitar crearla en la primera detección.
          const timerKey = observation.workOrderNumber;
          if (pendingRefineryQueueTimers.has(timerKey)) return;
          const queueTimer = window.setTimeout(() => {
            pendingRefineryQueueTimers.delete(timerKey);
            if (!active) return;

          const existingQueueRecord = refineryActivityRef.current?.queues.find(queue =>
            queue.workOrderNumber === observation.workOrderNumber &&
            queue.status === "processing" &&
            getRefineryRemainingSeconds(queue) > 0
          );
          const existingQueue = Boolean(existingQueueRecord);
          if (existingQueueRecord?.operationId) observation.operationId = existingQueueRecord.operationId;
          let stagedSetup: ReturnType<typeof parseRefinerySetupSnapshot> = null;
          let snapshots: NonNullable<ReturnType<typeof parseRefinerySetupSnapshot>>[] = [];
          try {
            const stored = JSON.parse(localStorage.getItem(snapshotsKey) ?? "[]");
            if (Array.isArray(stored)) snapshots = stored.filter((item): item is NonNullable<typeof item> => Boolean(item && typeof item === "object"));
          } catch { snapshots = []; }

          const normalizeName = (value: string) => value.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-zA-Z0-9]/g, "").toLocaleUpperCase();
          const normalizeLocation = (value: string) => value.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-zA-Z0-9]/g, "").toLocaleUpperCase();
          const compatible = (candidate: NonNullable<ReturnType<typeof parseRefinerySetupSnapshot>>) => {
            // The first-phase OCR can misread material names or qualities.
            // Do not reject a valid quote for that reason: the processing
            // screen is the authoritative source and will replace those rows.
            if (candidate.totalCostUec == null || !Number.isFinite(candidate.totalCostUec) || !candidate.materials.length) return false;
            // Never attach a quote from a previous refinery session/day to a new queue.
            const capturedAt = Date.parse(candidate.capturedAt);
            const quoteAgeMs = Date.now() - capturedAt;
            if (!Number.isFinite(capturedAt) || quoteAgeMs < 0 || quoteAgeMs > 6 * 60 * 60 * 1000) return false;
            if (candidate.location && observation.location &&
                normalizeLocation(candidate.location) !== normalizeLocation(observation.location)) return false;
            return true;
          };
          if (!existingQueue) {
            stagedSetup = [...snapshots].reverse().find(compatible) ?? null;
            if (!stagedSetup) {
              const message = "No se pudo validar la cola: no existe una cotización compatible (ubicación, materiales y calidades). Actividad no creada.";
              setRefineryQueueState({ status: "error", message });
              setRefineryOcrStatus(`ERROR: ${message}`);
              return;
            }
          }

          let usedSetup = false;
          if (stagedSetup) {
            observation.operationId = stagedSetup.operationId ?? crypto.randomUUID();
            observation.method = stagedSetup.method ?? observation.method;
            observation.selectedShip = stagedSetup.selectedShip ?? observation.selectedShip;
            observation.totalCostUec = stagedSetup.totalCostUec;
            usedSetup = true;
          }

          // Phase 2 is a name-correction pass only. All numeric values
          // (quality-associated input quantity and production) remain those
          // captured in phase 1. Match rows by quality, never by OCR name.
          const numericSource = stagedSetup?.materials ?? existingQueueRecord?.materials ?? [];
          const sourceGrades = numericSource.flatMap(item => item.qualityBreakdown ?? [{
            quality: item.quality,
            quantityCscu: item.quantityCscu,
            quantityScu: item.quantityScu,
            yieldScu: item.yieldScu,
            yieldCscu: item.yieldCscu,
            toDo: null,
            done: null
          }]);
          // A new queue may only consume a quote when every confirmed quality
          // has a complete numeric row in that exact quote. Never create a
          // partial order or borrow numbers from an unrelated/older quote.
          if (!existingQueue && stagedSetup) {
            const unmatchedGrades = observation.materials.flatMap(material =>
              (material.qualityBreakdown ?? [{ quality: material.quality }]).filter(grade => {
                const source = sourceGrades.find(item => item.quality != null && item.quality === grade.quality);
                return !source || source.quantityCscu == null || source.yieldCscu == null;
              }).map(grade => grade.quality ?? "desconocida")
            );
            if (unmatchedGrades.length) {
              const message = `No se creó la actividad: la cotización pendiente no coincide con las calidades de la cola (${unmatchedGrades.join(", ")}). Se conservaron intactas las actividades anteriores.`;
              setRefineryQueueState({ status: "error", message });
              setRefineryOcrStatus(`ERROR: ${message}`);
              return;
            }
          }
          observation.materials = observation.materials.map(live => {
            const liveGrades = live.qualityBreakdown ?? [{
              quality: live.quality,
              quantityCscu: null,
              quantityScu: null,
              yieldScu: null,
              yieldCscu: null,
              toDo: null,
              done: null
            }];
            const correctedGrades = liveGrades.map(grade => {
              const source = sourceGrades.find(item => item.quality != null && item.quality === grade.quality);
              return {
                ...grade,
                quantityCscu: source?.quantityCscu ?? null,
                quantityScu: source?.quantityScu ?? null,
                yieldCscu: source?.yieldCscu ?? null,
                yieldScu: source?.yieldScu ?? null,
                toDo: null,
                done: null
              };
            });
            const quantityCscu = correctedGrades.every(item => item.quantityCscu == null)
              ? null : correctedGrades.reduce((sum, item) => sum + (item.quantityCscu ?? 0), 0);
            const yieldCscu = correctedGrades.every(item => item.yieldCscu == null)
              ? null : correctedGrades.reduce((sum, item) => sum + (item.yieldCscu ?? 0), 0);
            return {
              ...live,
              quality: correctedGrades.length === 1 ? correctedGrades[0].quality : null,
              quantityCscu,
              quantityScu: quantityCscu == null ? null : Math.round(quantityCscu / 10 * 100) / 100,
              yieldCscu,
              yieldScu: yieldCscu == null ? null : Math.round(yieldCscu / 100 * 100) / 100,
              qualityBreakdown: correctedGrades.length > 1 ? correctedGrades : undefined
            };
          });

          const structuredObservation = { ...observation };
          const queueSnapshotsKey = "starlight.refineryQueueSnapshots";
          let queueSnapshots: Array<{ capturedAt: string; observation: typeof structuredObservation }> = [];
          try {
            const stored = JSON.parse(localStorage.getItem(queueSnapshotsKey) ?? "[]");
            if (Array.isArray(stored)) queueSnapshots = stored.filter(item =>
              item && typeof item === "object" && item.observation?.workOrderNumber
            );
          } catch { queueSnapshots = []; }
          const queueSignature = JSON.stringify({
            workOrderNumber: structuredObservation.workOrderNumber,
            timerText: structuredObservation.timerText,
            materials: structuredObservation.materials
          });
          const alreadyCaptured = queueSnapshots.some(item => JSON.stringify({
            workOrderNumber: item.observation.workOrderNumber,
            timerText: item.observation.timerText,
            materials: item.observation.materials
          }) === queueSignature);
          if (!alreadyCaptured) {
            queueSnapshots.push({ capturedAt: new Date().toISOString(), observation: structuredObservation });
            localStorage.setItem(queueSnapshotsKey, JSON.stringify(queueSnapshots.slice(-50)));
          }
          const nextActivity = applyRefinerySnapshot(refineryActivityRef.current, [structuredObservation]);
          const orderCreated = nextActivity?.queues.some(queue => queue.workOrderNumber === observation.workOrderNumber) === true;
          if (!nextActivity || !orderCreated) {
            const message = "No se pudieron guardar los datos de cola: no se pudo crear o actualizar la actividad.";
            setRefineryQueueState({ status: "error", message });
            setRefineryOcrStatus(`ERROR: ${message}`);
            return;
          }

          refineryActivityRef.current = nextActivity;
          setRefineryActivity(nextActivity);
          if (usedSetup && stagedSetup) {
            // Consume only the exact snapshot matched to this Work Order.
            const remaining = snapshots.filter(item => item !== stagedSetup);
            localStorage.setItem(snapshotsKey, JSON.stringify(remaining));
            setRefineryQuoteNotice("");
            setRefineryOcrStatus(`Actividad de refinería creada · orden ${observation.workOrderNumber}. Snapshot asociado y archivado.`);
          }

          setRefineryQueueState({ status: "success", message: `Datos de cola capturados y validados · Actividad ${refineryActivityRef.current?.code ?? "de refinería"} guardada en Minería Espacial (orden ${observation.workOrderNumber}).` });
          setRefineryOcrCapture(null);
          setRefineryOcrPreview("");
          }, 3000);
          pendingRefineryQueueTimers.set(timerKey, queueTimer);
        }));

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
    return () => {
      active = false;
      pendingRefineryQueueTimers.forEach(timer => window.clearTimeout(timer));
      pendingRefineryQueueTimers.clear();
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

  async function chooseStarCitizenExe() {
    const selected = await open({ multiple: false, directory: false, title: "Seleccionar StarCitizen.exe", filters: [{ name: "Star Citizen", extensions: ["exe"] }] });
    if (typeof selected === "string") setRefineryOcrConfig(current => ({ ...current, executablePath: selected }));
  }

  async function detectStarCitizen() {
    try {
      const status = await invoke<{ running: boolean; windowTitle: string | null; executablePath: string }>("get_star_citizen_status");
      setGameWindowStatus(status.running ? (status.windowTitle?.startsWith("VENTANA_NO_CAPTURABLE:") ? "Star Citizen ejecutándose · ventana todavía no capturable" : `Juego detectado · ${status.windowTitle || "Ventana principal"}`) : "Juego no iniciado · StarCitizen.exe no está ejecutándose");
    } catch (reason) { setGameWindowStatus("No se pudo detectar el juego: " + String(reason)); }
  }

  async function chooseOcrTestImage(phase: "setup" | "confirmed") {
    setOcrFilePreview("");
    const selected = await open({ multiple: false, directory: false, title: phase === "setup" ? "Seleccionar imagen de prueba · Pantalla 1" : "Seleccionar imagen de prueba · Pantalla 2", filters: [{ name: "Imágenes", extensions: ["png", "jpg", "jpeg"] }] });
    if (typeof selected !== "string") return;
    if (phase === "setup") { setOcrTestSetupPath(selected); setOcrTestSetupUrl(""); }
    else { setOcrTestConfirmedPath(selected); setOcrTestConfirmedUrl(""); }
    setOcrFileStatus("Cargando imagen de prueba…");
    try {
      const dataUrl = await invoke<string>("load_ocr_reference_image", { path: selected });
      if (phase === "setup") setOcrTestSetupUrl(dataUrl); else setOcrTestConfirmedUrl(dataUrl);
      setOcrFileStatus(phase === "setup" ? "Imagen de prueba 1 cargada." : "Imagen de prueba 2 cargada.");
    } catch (reason) { setOcrFileStatus("No se pudo cargar la imagen de prueba: " + String(reason)); }
  }

  async function testOcrImageFile() {
    setError("");
    setOcrFilePreview("");
    if (!ocrTestSetupPath || !ocrTestConfirmedPath) { setOcrFileStatus("Selecciona las dos imágenes independientes en este panel de prueba."); return; }
    if (!refineryOcrConfig.regions.length || !refineryOcrConfig.confirmedRegions.length) { setOcrFileStatus("Faltan regiones en el perfil: configura y guarda las zonas de ambas pantallas en el editor superior."); return; }
    setOcrFileName((ocrTestSetupPath.split(/[\\/]/).pop() ?? "Prueba pantalla 1") + " + " + (ocrTestConfirmedPath.split(/[\\/]/).pop() ?? "Prueba pantalla 2"));
    setOcrFileStatus("Procesando las imágenes independientes con las regiones guardadas…");
    try {
      const [setupText, confirmedText] = await Promise.all([
        invoke<string>("recognize_refinery_image_file", { path: ocrTestSetupPath, regions: refineryOcrConfig.regions }),
        invoke<string>("recognize_refinery_image_file", { path: ocrTestConfirmedPath, regions: refineryOcrConfig.confirmedRegions })
      ]);
      const consolidated = reconcileRefineryOcr(setupText, confirmedText);
      const report = consolidated ? [
        "===== ORDEN DE REFINERÍA · RESULTADO CONSOLIDADO =====",
        "Identificador: " + consolidated.observation.workOrderNumber,
        "Ubicación: " + (consolidated.observation.location ?? "NO DISPONIBLE"),
        "Nave: " + (consolidated.observation.selectedShip ?? "NO DISPONIBLE"),
        "Procesamiento: " + (consolidated.observation.method ?? "NO DISPONIBLE"),
        "Precio total: " + (consolidated.observation.totalCostUec == null ? "NO DISPONIBLE" : consolidated.observation.totalCostUec + " UEC"),
        "Estado: " + (consolidated.observation.processing ? "PROCESANDO" : "NO CONFIRMADO"),
        "Temporizador: " + consolidated.observation.timerText,
        "",
        "FILAS ORIGINALES DETECTADAS",
        ...consolidated.observation.materials.flatMap(item => {
          const rows = item.qualityBreakdown ?? [{ quality: item.quality, quantityCscu: item.quantityCscu, yieldCscu: item.yieldCscu }];
          return rows.map((row, index) => item.material + " · fila " + (index + 1) + " · calidad " + (row.quality ?? "NO DISPONIBLE") + " · cantidad " + (row.quantityCscu ?? "NO DISPONIBLE") + " CSCU · producción " + (row.yieldCscu ?? "NO DISPONIBLE") + " CSCU");
        }),
        "",
        "MATERIALES CONSOLIDADOS",
        ...consolidated.observation.materials.map(item => item.material + " · calidad " + (item.quality == null ? (item.qualityBreakdown?.map(row=>row.quality).join("/") ?? "NO DISPONIBLE") : item.quality) + " · cantidad " + (item.quantityCscu ?? "NO DISPONIBLE") + " CSCU · producción " + (item.yieldCscu ?? "NO DISPONIBLE") + " CSCU"),
        "",
        "MATERIALES CONFIRMADOS EN PANTALLA 2: " + (consolidated.confirmedMaterials.map(item=>item.material).join(", ") || "NINGUNO"),
        "",
        "OBSERVACIONES",
        ...(consolidated.warnings.length ? consolidated.warnings : ["Sin discrepancias estructurales detectadas."])
      ].join("\\n") : "No se pudo construir una orden consolidada: no se reconocieron materiales de configuración suficientes.";
      setOcrFilePreview(report);
      setOcrFileStatus(consolidated ? "Contraste completado: se ha generado una única orden consolidada con los datos disponibles." : "No se ha podido generar una orden consolidada. Revisa las regiones y la lectura OCR.");
    } catch (reason) { setOcrFileStatus("No se pudieron procesar las imágenes de prueba: " + String(reason)); }
  }

  function capturePpOcrShortcut(event: KeyboardEvent<HTMLInputElement>) {
    event.preventDefault();
    const modifiers: string[] = [];
    if (event.ctrlKey || event.metaKey) modifiers.push("CommandOrControl");
    if (event.altKey) modifiers.push("Alt");
    if (event.shiftKey) modifiers.push("Shift");
    const key = event.code.startsWith("Key") ? event.code.slice(3) : event.code.startsWith("Digit") ? event.code.slice(5) : event.code;
    if (["ControlLeft","ControlRight","ShiftLeft","ShiftRight","AltLeft","AltRight","MetaLeft","MetaRight"].includes(key) || modifiers.length === 0) return;
    const shortcut = [...modifiers, key].join("+");
    if (shortcut === refineryOcrConfig.shortcut) { setPpOcrStatus("Ese atajo ya pertenece al OCR de refinería. Elige otra combinación."); return; }
    localStorage.setItem("starlight.ppOcrShortcut", shortcut);
    setPpOcrShortcut(shortcut);
  }

  async function analyzePpOcrUpload(file: File) {
    if (ppOcrBusy) return;
    if (!/^image\/(png|jpeg)$/i.test(file.type)) { setPpOcrStatus("ERROR PP-OCRv6 · Selecciona una imagen PNG o JPG."); return; }
    if (file.size > 25 * 1024 * 1024) { setPpOcrStatus("ERROR PP-OCRv6 · La imagen supera el límite de 25 MB."); return; }
    const reader = new FileReader();
    reader.onload = () => {
      setPpOcrSourceUrl(String(reader.result ?? ""));
      setPpOcrZoneDraft(null); setPpOcrZoneStart(null);
      setPpOcrStatus("Captura cargada. Dibuja una o varias zonas sobre la imagen y pulsa ANALIZAR ZONAS.");
      setPpOcrZoneResults([]);
    };
    reader.onerror = () => setPpOcrStatus("ERROR PP-OCRv6 · No se pudo cargar la imagen.");
    reader.readAsDataURL(file);
  }

  function savePpOcrZone() {
    if (!ppOcrZoneDraft || ppOcrZoneDraft.width < 0.01 || ppOcrZoneDraft.height < 0.01) return;
    const zone = { id: crypto.randomUUID(), label: ppOcrZoneLabel.trim() || `ZONA ${ppOcrZones.length+1}`, ...ppOcrZoneDraft };
    const next = [...ppOcrZones, zone];
    setPpOcrZones(next); localStorage.setItem("starlight.ppOcrZones", JSON.stringify(next));
    setPpOcrZoneDraft(null); setPpOcrZoneStart(null);
    setPpOcrStatus(`Zona «${zone.label}» guardada. Puedes dibujar otra zona.`);
  }

  async function analyzePpOcrZones() {
    if (ppOcrBusy || !ppOcrSourceUrl) return;
    setPpOcrBusy(true); setPpOcrStatus("Analizando las zonas seleccionadas con PP-OCRv6 Small…");
    try {
      const image = new Image();
      image.src = ppOcrSourceUrl;
      await new Promise<void>((resolve,reject)=>{ image.onload=()=>resolve(); image.onerror=()=>reject(new Error("No se pudo decodificar la captura.")); });
      const zones = ppOcrZones.length ? ppOcrZones : [{id:"full",label:"IMAGEN COMPLETA",x:0,y:0,width:1,height:1}];
      const results: Array<{label:string;text:string}> = [];
      for (const zone of zones) {
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1,Math.round(image.naturalWidth*zone.width));
        canvas.height = Math.max(1,Math.round(image.naturalHeight*zone.height));
        const context = canvas.getContext("2d");
        if (!context) throw new Error("No se pudo preparar el recorte de la zona.");
        context.drawImage(image,Math.round(image.naturalWidth*zone.x),Math.round(image.naturalHeight*zone.y),canvas.width,canvas.height,0,0,canvas.width,canvas.height);
        const blob = await new Promise<Blob>((resolve,reject)=>canvas.toBlob(value=>value?resolve(value):reject(new Error("No se pudo recortar la zona.")),"image/png"));
        const bytes = Array.from(new Uint8Array(await blob.arrayBuffer()));
        const result = await invoke<{text:string;imageDataUrl:string;diagnostics:string;capturedAt:string}>("analyze_pp_ocr_image",{imageBytes:bytes,fileName:`ppocr-zone-${zone.id}.png`});
        results.push({label:zone.label,text:result.text});
      }
      const text = results.map(item=>`[ ${item.label} ]\\n${item.text}`).join("\\n\\n");
      setPpOcrZoneResults(results);
      setPpOcrResult({text,imageDataUrl:ppOcrSourceUrl,diagnostics:`Motor: PP-OCRv6 Small · análisis independiente por zonas\\nZonas analizadas: ${zones.length}\\nCada zona se recortó antes de ejecutar el reconocimiento.\\nLas zonas guardadas usan coordenadas normalizadas (0–1).\\nCaptura: ${image.naturalWidth}×${image.naturalHeight}`,capturedAt:new Date().toISOString()});
      setPpOcrStatus(`ANÁLISIS COMPLETADO · ${zones.length} zona(s).`);
    } catch(reason) { setPpOcrStatus("ERROR PP-OCRv6 · "+String(reason)); }
    finally { setPpOcrBusy(false); }
  }

  async function capturePpOcrNow(source: string = "botón de prueba") {
    if (ppOcrBusy) return;
    setPpOcrBusy(true);
    setPpOcrStatus("Capturando la ventana de Star Citizen e iniciando PP-OCRv6 Small…");
    try {
      const result = await invoke<{text:string;imageDataUrl:string;diagnostics:string;capturedAt:string}>("capture_pp_ocr_now");
      setPpOcrResult(result);
      setPpOcrStatus(`CAPTURA Y PP-OCRv6 CORRECTOS · ${source} · ${result.capturedAt}`);
    } catch (reason) { setPpOcrStatus("ERROR PP-OCRv6 · " + String(reason)); }
    finally { setPpOcrBusy(false); }
  }

  async function captureRefineryNow(source: "atajo" | "botón" = "botón") {
    if (ocrCaptureBusyRef.current) {
      setRefineryCaptureDiagnostics("CAPTURA OMITIDA · Ya hay una captura en curso.");
      return;
    }
    ocrCaptureBusyRef.current = true;
    setError("");
    setRefineryCaptureDiagnostics(`CAPTURA SOLICITADA · Origen: ${source}.`);
    setRefineryOcrStatus("Capturando la ventana de Star Citizen y ejecutando OCR…");
    try {
      const capture = await invoke<RefineryOcrCapture>("capture_refinery_ocr_now", {
        config: {
          enabled: refineryOcrConfigRef.current.enabled,
          displayIndex: refineryOcrConfigRef.current.displayIndex,
          intervalMs: refineryOcrConfigRef.current.intervalMs,
          executablePath: refineryOcrConfigRef.current.executablePath,
          regions: refineryOcrConfigRef.current.regions,
          confirmedRegions: refineryOcrConfigRef.current.confirmedRegions
        }
      });
      setRefineryOcrCapture(capture);
      setRefineryOcrPreview(capture.text.slice(0, 4000));
      setRefineryOcrStatus(`Captura procesada · ${capture.framesRecognized}/${capture.framesCaptured} fotogramas reconocidos.`);
      setRefineryCaptureDiagnostics(`CAPTURA Y OCR CORRECTOS · ${capture.framesRecognized}/${capture.framesCaptured} fotogramas · ${capture.width}×${capture.height}. Esperando validación de fase.`);
    } catch (reason) {
      const message = String(reason);
      setRefineryOcrStatus(`ERROR DE CAPTURA/OCR: ${message}`);
      setRefineryCaptureDiagnostics(`ERROR · ${message}`);
      setRefineryOcrPreview("");
    } finally {
      ocrCaptureBusyRef.current = false;
    }
  }

  async function testRefineryOcr() {
    await captureRefineryNow("botón");
  }

  useEffect(() => {
    let active = true;
    const shortcut = refineryOcrConfig.shortcut;
    if (!shortcut) return;
    void (async () => {
      try {
        await unregister(shortcut).catch(() => {});
        await register(shortcut, async event => {
          if (event.state !== "Pressed" || !active) return;
          await captureRefineryNow("atajo");
        });
      } catch (reason) {
        if (active) setRefineryOcrStatus("No se pudo registrar el atajo global: " + String(reason));
      }
    })();
    return () => { active = false; void unregister(shortcut).catch(() => {}); };
  }, [refineryOcrConfig.shortcut]);

  useEffect(() => {
    let active = true;
    const shortcut = ppOcrShortcut;
    if (!shortcut) return;
    if (shortcut === refineryOcrConfig.shortcut) {
      setPpOcrStatus("ERROR · El atajo PP-OCRv6 no puede coincidir con el atajo del OCR de refinería.");
      return;
    }
    void (async () => {
      try {
        await unregister(shortcut).catch(() => {});
        await register(shortcut, async event => {
          if (event.state !== "Pressed" || !active) return;
          await capturePpOcrNow("atajo global");
        });
        if (active) setPpOcrStatus("PP-OCRv6 Small preparado · captura independiente disponible.");
      } catch (reason) {
        if (active) setPpOcrStatus("No se pudo registrar el atajo PP-OCRv6: " + String(reason));
      }
    })();
    return () => { active = false; void unregister(shortcut).catch(() => {}); };
  }, [ppOcrShortcut, refineryOcrConfig.shortcut]);

  useEffect(() => {
    if (section !== "ajustes") return;
    void detectStarCitizen();
    const timer = window.setInterval(() => { void detectStarCitizen(); }, 5000);
    return () => window.clearInterval(timer);
  }, [section, refineryOcrConfig.executablePath]);

  function captureOcrShortcut(event: KeyboardEvent<HTMLInputElement>) {
    event.preventDefault();
    const modifiers: string[] = [];
    if (event.ctrlKey || event.metaKey) modifiers.push("CommandOrControl");
    if (event.altKey) modifiers.push("Alt");
    if (event.shiftKey) modifiers.push("Shift");
    const key = event.code.startsWith("Key") ? event.code.slice(3) : event.code.startsWith("Digit") ? event.code.slice(5) : event.code;
    if (["ControlLeft","ControlRight","ShiftLeft","ShiftRight","AltLeft","AltRight","MetaLeft","MetaRight"].includes(key)) return;
    if (modifiers.length === 0) return;
    const shortcut = [...modifiers, key].join("+");
    localStorage.setItem("starlight.refineryOcrShortcut", shortcut);
    setRefineryOcrConfig(current => ({ ...current, shortcut }));
  }



  async function setRefineryOcrEnabled(enabled: boolean) {
    setError("");
    try {
      const saved = await invoke<RefineryOcrConfig>("save_refinery_ocr_config", {
        config: {
          enabled,
          displayIndex: refineryOcrConfig.displayIndex,
          intervalMs: refineryOcrConfig.intervalMs,
          executablePath: refineryOcrConfig.executablePath,
          regions: refineryOcrConfig.regions,
          confirmedRegions: refineryOcrConfig.confirmedRegions
        }
      });
      setRefineryOcrConfig(current => ({ ...saved, shortcut: current.shortcut }));
      setRefineryOcrStatus(enabled
        ? "Detección automática iniciada. El OCR detallado solo se activará al entrar en la interfaz de refinería."
        : "Detección automática detenida.");
    } catch (reason) {
      setRefineryOcrStatus("No se pudo cambiar la captura automática: " + String(reason));
    }
  }


  async function saveRefineryOcrConfig() {
    setError("");
    try {
      const saved = await invoke<RefineryOcrConfig>("save_refinery_ocr_config", { config: { enabled: refineryOcrConfig.enabled, displayIndex: refineryOcrConfig.displayIndex, intervalMs: refineryOcrConfig.intervalMs, executablePath: refineryOcrConfig.executablePath, regions: refineryOcrConfig.regions, confirmedRegions: refineryOcrConfig.confirmedRegions } });
      setRefineryOcrConfig(current => ({ ...saved, shortcut: current.shortcut }));
      setRefineryOcrStatus(saved.enabled ? "Configuración guardada; detección de refinería activa." : "Detección de refinería desactivada");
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
      <div className="settings-grid">
      <div className="settings-section">
        <h3>MONITOR DE GAME.LOG</h3>
        <p>Estado: <strong className={watching ? "green" : "amber"}>{monitorMessage || (watching ? "Game.log detectado" : "Esperando Game.log")}</strong></p>
        <p>Al iniciar, recupera las compras y ventas de todas las sesiones de hoy desde LIVE\\logbackups y el Game.log activo. Después continúa leyendo el archivo activo en tiempo real.</p>
        <div className="pathbar"><input aria-label="Ruta de Game.log" value={logPath} readOnly spellCheck={false}/><button className="secondary-action" onClick={choosePath}>CAMBIAR RUTA…</button></div>
      </div>
      <div className="settings-section pp-ocr-settings settings-section-wide">
        <h3>PP-OCRv6 SMALL · MOTOR OCR INDEPENDIENTE</h3>
        <p>Motor OCR basado en ONNX Runtime. Utiliza exclusivamente una captura de la ventana de Star Citizen; no modifica ni utiliza el OCR de refinería existente. Los modelos se descargan en el primer uso y se guardan localmente.</p>
        <div className="pp-ocr-toolbar">
          <label className="ocr-control-card">ATAJO GLOBAL PP-OCRv6
            <input type="text" readOnly value={ppOcrShortcut.replaceAll("CommandOrControl", "Ctrl")} onKeyDown={capturePpOcrShortcut} placeholder="Pulsa Ctrl/Alt/Mayús + tecla"/>
            <small>Atajo propio e independiente. Predeterminado: Ctrl + Mayús + F9.</small>
          </label>
          <div className="pp-ocr-action">
            <button type="button" disabled={ppOcrBusy} onClick={() => void capturePpOcrNow()}>{ppOcrBusy ? "PROCESANDO…" : "PROBAR CAPTURA + PP-OCRv6"}</button>
            <small>La primera ejecución puede tardar más porque descarga los modelos.</small>
          </div>
        </div>
        <div className="pp-ocr-upload">
          <label htmlFor="pp-ocr-image-upload">CARGAR CAPTURA PARA DEFINIR ZONAS</label>
          <input id="pp-ocr-image-upload" type="file" accept="image/png,image/jpeg" disabled={ppOcrBusy} onChange={event => { const file=event.currentTarget.files?.[0]; event.currentTarget.value=""; if(file) void analyzePpOcrUpload(file); }}/>
          <small>PNG/JPG hasta 25 MB. Dibuja rectángulos sobre la captura para indicar qué partes debe leer PP-OCRv6.</small>
          {ppOcrSourceUrl && <div className="pp-ocr-zone-editor">
            <div className="pathbar">
              <select aria-label="Tipo de zona OCR" value={ppOcrZoneLabel} onChange={event=>setPpOcrZoneLabel(event.target.value)}>
                <option>UBICACIÓN</option><option>MATERIAS PRIMAS</option><option>PROCESAMIENTO / RENDIMIENTO</option><option>TABLA DE MATERIALES</option><option>PRECIO TOTAL</option><option>ESTADO / TEMPORIZADOR</option><option>NOMBRES COMPLETOS DE MATERIALES</option><option>COLA EN PROCESO</option><option>IGNORAR · ESPECIALIZACIONES</option>
              </select>
              <button type="button" className="secondary-action" disabled={!ppOcrZoneDraft || ppOcrZoneDraft.width<0.01 || ppOcrZoneDraft.height<0.01} onClick={savePpOcrZone}>AÑADIR ZONA DIBUJADA</button>
              <button type="button" className="secondary-action" onClick={()=>{setPpOcrZones([]);localStorage.removeItem("starlight.ppOcrZones");setPpOcrZoneDraft(null);setPpOcrZoneStart(null);setPpOcrStatus("Zonas eliminadas.");}}>BORRAR TODAS</button>
              <button type="button" disabled={ppOcrBusy} onClick={()=>void analyzePpOcrZones()}>{ppOcrBusy?"ANALIZANDO…":"ANALIZAR ZONAS"}</button>
            </div>
            <div className="pp-ocr-zone-canvas"
              onPointerDown={event=>{const rect=event.currentTarget.getBoundingClientRect();const x=Math.max(0,Math.min(1,(event.clientX-rect.left)/rect.width));const y=Math.max(0,Math.min(1,(event.clientY-rect.top)/rect.height));setPpOcrZoneStart({x,y});setPpOcrZoneDraft({x,y,width:0,height:0});event.currentTarget.setPointerCapture(event.pointerId);}}
              onPointerMove={event=>{if(!ppOcrZoneStart)return;const rect=event.currentTarget.getBoundingClientRect();const x=Math.max(0,Math.min(1,(event.clientX-rect.left)/rect.width));const y=Math.max(0,Math.min(1,(event.clientY-rect.top)/rect.height));setPpOcrZoneDraft({x:Math.min(x,ppOcrZoneStart.x),y:Math.min(y,ppOcrZoneStart.y),width:Math.abs(x-ppOcrZoneStart.x),height:Math.abs(y-ppOcrZoneStart.y)});}}
              onPointerUp={event=>{if(ppOcrZoneStart){const rect=event.currentTarget.getBoundingClientRect();const x=Math.max(0,Math.min(1,(event.clientX-rect.left)/rect.width));const y=Math.max(0,Math.min(1,(event.clientY-rect.top)/rect.height));setPpOcrZoneDraft({x:Math.min(x,ppOcrZoneStart.x),y:Math.min(y,ppOcrZoneStart.y),width:Math.abs(x-ppOcrZoneStart.x),height:Math.abs(y-ppOcrZoneStart.y)});}setPpOcrZoneStart(null);}}>
              <img src={ppOcrSourceUrl} alt="Captura de referencia para delimitar zonas PP-OCRv6" draggable={false} style={{display:"block",width:"100%",height:"auto",border:"1px solid #59616d"}}/>
              {ppOcrZones.map(zone=><div key={zone.id} style={{position:"absolute",left:(zone.x*100)+"%",top:(zone.y*100)+"%",width:(zone.width*100)+"%",height:(zone.height*100)+"%",border:"2px solid #f59e0b",background:"rgba(245,158,11,.12)",boxSizing:"border-box",pointerEvents:"none"}}><span style={{position:"absolute",left:0,top:0,background:"#f59e0b",color:"#111",fontSize:"11px",lineHeight:1.2,padding:"3px 5px"}}>{zone.label}</span></div>)}
              {ppOcrZoneDraft && <div style={{position:"absolute",left:(ppOcrZoneDraft.x*100)+"%",top:(ppOcrZoneDraft.y*100)+"%",width:(ppOcrZoneDraft.width*100)+"%",height:(ppOcrZoneDraft.height*100)+"%",border:"2px dashed #38bdf8",background:"rgba(56,189,248,.12)",boxSizing:"border-box",pointerEvents:"none"}}/>}
            </div>
            <div className="ocr-region-list">
              {ppOcrZones.map(zone=><div key={zone.id} className="pathbar"><strong>{zone.label}</strong><small>{Math.round(zone.x*100)}%, {Math.round(zone.y*100)}% · {Math.round(zone.width*100)}×{Math.round(zone.height*100)}%</small><button type="button" className="secondary-action" onClick={()=>{const next=ppOcrZones.filter(item=>item.id!==zone.id);setPpOcrZones(next);localStorage.setItem("starlight.ppOcrZones",JSON.stringify(next));}}>ELIMINAR</button></div>)}
            </div>
            <p className="telemetry-status">{ppOcrZones.length?ppOcrZones.length+" zona(s) guardadas. Dibuja otra región o ejecuta el análisis.":"Sin zonas guardadas. Dibuja un rectángulo y pulsa AÑADIR ZONA DIBUJADA."}</p>
          </div>}
        </div>
        <p className={ppOcrStatus.startsWith("ERROR") ? "pp-ocr-status is-error" : "pp-ocr-status"}>{ppOcrStatus}</p>
        {ppOcrResult && <div className="pp-ocr-result">
          <div className="pp-ocr-image"><img src={ppOcrResult.imageDataUrl} alt="Captura independiente de Star Citizen procesada por PP-OCRv6 Small"/></div>
          <div className="pp-ocr-text">
            <h4>TEXTO RECONOCIDO</h4>
            <pre>{ppOcrResult.text}</pre>
            <h4>DIAGNÓSTICO</h4>
            <pre>{ppOcrResult.diagnostics}</pre>
          </div>
        </div>}
      </div>
      <div className="settings-section refinery-ocr-settings settings-section-wide">
        <h3>LECTURA OCR DE REFINERÍA</h3>
        <p>La captura se limita a la ventana de Star Citizen (StarCitizen.exe). No se captura el escritorio ni otras aplicaciones. Windows OCR procesa las imágenes localmente; no se envían a Internet.</p>
        <div className="pathbar">
          <input aria-label="Ruta de StarCitizen.exe" value={refineryOcrConfig.executablePath} onChange={event => setRefineryOcrConfig(current => ({ ...current, executablePath: event.target.value }))} placeholder="Ruta de instalación de StarCitizen.exe" spellCheck={false}/>
          <button className="secondary-action" onClick={chooseStarCitizenExe}>BUSCAR STAR CITIZEN</button>
          <button onClick={saveRefineryOcrConfig}>GUARDAR RUTA</button>
        </div>
        <div className="ocr-status-row">
          <span className={`ocr-runtime-status ${gameWindowStatus.startsWith("Juego detectado") ? "is-active" : ""}`}>{gameWindowStatus}</span>
          <span className={refineryOcrConfig.enabled ? "ocr-runtime-status is-active" : "ocr-runtime-status"}>{refineryOcrConfig.enabled ? "DETECCIÓN ACTIVA · OCR detallado solo en la refinería" : "DETECCIÓN DESACTIVADA"}</span>
        </div>
        <div className="ocr-controls-grid">
          <label className="ocr-control-card">ATAJO DE CAPTURA INMEDIATA
            <input type="text" readOnly value={refineryOcrConfig.shortcut.replaceAll("CommandOrControl", "Ctrl")} onKeyDown={captureOcrShortcut} placeholder="Pulsa la combinación deseada" />
            <small>Haz clic y pulsa una combinación con Ctrl, Alt o Mayús. Al usarla se captura la ventana del juego, se ejecuta el OCR y se inicia la validación; no activa ni desactiva la detección.</small>
          </label>
          <label className="ocr-control-card">FRECUENCIA DE CAPTURA
            <select value={refineryOcrConfig.intervalMs} onChange={event => setRefineryOcrConfig(current => ({ ...current, intervalMs: Number(event.target.value) }))}>
              <option value={1000}>1 segundo</option><option value={2500}>2,5 segundos</option><option value={5000}>5 segundos</option><option value={10000}>10 segundos</option><option value={15000}>15 segundos</option>
            </select>
            <small>Frecuencia de comprobación; el OCR detallado solo se activa al detectar la interfaz de refinería.</small>
          </label>
        </div>
        <div className="ocr-region-editor">
          <h4>PERFIL DE ZONAS OCR · CONFIGURACIÓN ADMINISTRATIVA</h4>
          <p>Configura las dos pantallas de la refinería por separado: antes de confirmar la orden y después de confirmar, cuando aparece la cola en proceso. Cada pantalla conserva sus propias regiones.</p>
          <div className="pathbar">
            <button type="button" className={ocrReferenceView === "initial" ? "" : "secondary-action"} onClick={()=>{setOcrReferenceView("initial");setOcrRegionDraft(null);setOcrRegionStart(null);}}>PANTALLA 1 · CONFIGURAR ORDEN</button>
            <button type="button" className={ocrReferenceView === "confirmed" ? "" : "secondary-action"} onClick={()=>{setOcrReferenceView("confirmed");setOcrRegionDraft(null);setOcrRegionStart(null);}}>PANTALLA 2 · COLA CONFIRMADA</button>
          </div>
          <div className="ocr-actions">
            <button type="button" className="secondary-action" onClick={async () => { const selected = await open({multiple:false,directory:false,title:ocrReferenceView === "initial" ? "Captura de la pantalla de configuración" : "Captura de la cola confirmada",filters:[{name:"Imágenes",extensions:["png","jpg","jpeg"]}]}); if(typeof selected === "string"){ if(ocrReferenceView === "initial"){setOcrEditorImagePath(selected);setOcrEditorImageUrl("");}else{setOcrConfirmedImagePath(selected);setOcrConfirmedImageUrl("");} setOcrFileStatus("Cargando captura…"); try{const dataUrl=await invoke<string>("load_ocr_reference_image",{path:selected}); if(ocrReferenceView === "initial")setOcrEditorImageUrl(dataUrl);else setOcrConfirmedImageUrl(dataUrl);setOcrFileStatus("Captura cargada. Ya puedes dibujar las regiones de esta pantalla.");}catch(reason){setOcrFileStatus("No se pudo cargar la captura: "+String(reason));}}}}>CARGAR CAPTURA DE ESTA PANTALLA…</button>
          </div>
          <p className="telemetry-status">{ocrReferenceView === "initial" ? (ocrEditorImagePath ? ocrEditorImagePath.split(/[\\/]/).pop() : "Sin captura de configuración cargada") : (ocrConfirmedImagePath ? ocrConfirmedImagePath.split(/[\\/]/).pop() : "Sin captura de cola confirmada cargada")}</p>
          {(ocrReferenceView === "initial" ? ocrEditorImageUrl : ocrConfirmedImageUrl) && <div style={{position:"relative",width:"100%",maxWidth:"1100px",lineHeight:0,userSelect:"none",touchAction:"none"}} onPointerDown={event=>{const rect=event.currentTarget.getBoundingClientRect();const x=Math.max(0,Math.min(1,(event.clientX-rect.left)/rect.width));const y=Math.max(0,Math.min(1,(event.clientY-rect.top)/rect.height));setOcrRegionStart({x,y});setOcrRegionDraft({x,y,width:0,height:0});event.currentTarget.setPointerCapture(event.pointerId);}} onPointerMove={event=>{if(!ocrRegionStart)return;const rect=event.currentTarget.getBoundingClientRect();const x=Math.max(0,Math.min(1,(event.clientX-rect.left)/rect.width));const y=Math.max(0,Math.min(1,(event.clientY-rect.top)/rect.height));setOcrRegionDraft({x:Math.min(x,ocrRegionStart.x),y:Math.min(y,ocrRegionStart.y),width:Math.abs(x-ocrRegionStart.x),height:Math.abs(y-ocrRegionStart.y)});}} onPointerUp={event=>{if(ocrRegionStart){const rect=event.currentTarget.getBoundingClientRect();const x=Math.max(0,Math.min(1,(event.clientX-rect.left)/rect.width));const y=Math.max(0,Math.min(1,(event.clientY-rect.top)/rect.height));setOcrRegionDraft({x:Math.min(x,ocrRegionStart.x),y:Math.min(y,ocrRegionStart.y),width:Math.abs(x-ocrRegionStart.x),height:Math.abs(y-ocrRegionStart.y)});}setOcrRegionStart(null);}}>
            <img src={ocrReferenceView === "initial" ? ocrEditorImageUrl : ocrConfirmedImageUrl} alt="Captura de referencia de la pantalla seleccionada" draggable={false} style={{display:"block",width:"100%",height:"auto",border:"1px solid #59616d"}}/>
            {(ocrReferenceView === "initial" ? refineryOcrConfig.regions : refineryOcrConfig.confirmedRegions).map(region=><div key={region.id} style={{position:"absolute",left:(region.x*100)+"%",top:(region.y*100)+"%",width:(region.width*100)+"%",height:(region.height*100)+"%",border:"2px solid #f59e0b",background:"rgba(245,158,11,.12)",boxSizing:"border-box",pointerEvents:"none"}}><span style={{position:"absolute",left:0,top:0,background:"#f59e0b",color:"#111",fontSize:"11px",lineHeight:1.2,padding:"3px 5px"}}>{region.label}</span></div>)}
            {ocrRegionDraft && <div style={{position:"absolute",left:(ocrRegionDraft.x*100)+"%",top:(ocrRegionDraft.y*100)+"%",width:(ocrRegionDraft.width*100)+"%",height:(ocrRegionDraft.height*100)+"%",border:"2px dashed #38bdf8",background:"rgba(56,189,248,.12)",pointerEvents:"none"}}/>}
          </div>}
          <div className="pathbar"><select value={ocrRegionLabel} onChange={event=>setOcrRegionLabel(event.target.value)}><option>UBICACIÓN</option><option>MATERIAS PRIMAS</option><option>PROCESAMIENTO / RENDIMIENTO</option><option>TABLA DE MATERIALES</option><option>CAPACIDAD DE REFINERÍA</option><option>NAVE / VEHÍCULO</option><option>PRECIO TOTAL</option><option>ESTADO / TEMPORIZADOR</option><option>NOMBRES COMPLETOS DE MATERIALES</option><option>COLA EN PROCESO</option><option>IGNORAR · ESPECIALIZACIONES</option></select><button type="button" className="secondary-action" disabled={!(ocrReferenceView === "initial" ? ocrEditorImageUrl : ocrConfirmedImageUrl) || !ocrRegionDraft || ocrRegionDraft.width<0.01 || ocrRegionDraft.height<0.01} onClick={()=>{if(!ocrRegionDraft)return;setRefineryOcrConfig(current=>ocrReferenceView === "initial" ? {...current,regions:[...current.regions,{id:crypto.randomUUID(),label:ocrRegionLabel,...ocrRegionDraft}]} : {...current,confirmedRegions:[...current.confirmedRegions,{id:crypto.randomUUID(),label:ocrRegionLabel,...ocrRegionDraft}]});setOcrRegionDraft(null);}}>AÑADIR ZONA DIBUJADA</button></div>
          <div className="ocr-region-list">{(ocrReferenceView === "initial" ? refineryOcrConfig.regions : refineryOcrConfig.confirmedRegions).map(region=><div key={region.id} className="pathbar"><strong>{region.label}</strong><small>{Math.round(region.x*100)}%, {Math.round(region.y*100)}% · {Math.round(region.width*100)}×{Math.round(region.height*100)}%</small><button type="button" className="secondary-action" onClick={()=>setRefineryOcrConfig(current=>ocrReferenceView === "initial" ? {...current,regions:current.regions.filter(item=>item.id!==region.id)} : {...current,confirmedRegions:current.confirmedRegions.filter(item=>item.id!==region.id)})}>ELIMINAR</button></div>)}</div>
          <p className="telemetry-status">Pantalla 1 y pantalla 2 guardan coordenadas independientes. En la segunda puedes delimitar los nombres completos y la cola confirmada para contrastarlos con la orden inicial.</p>
          <button type="button" onClick={saveRefineryOcrConfig}>GUARDAR PERFIL DE AMBAS PANTALLAS</button>
        </div>
        <div className="ocr-actions">
          <button className="secondary-action" onClick={() => void setRefineryOcrEnabled(!refineryOcrConfig.enabled)}>{refineryOcrConfig.enabled ? "DETENER DETECCIÓN AUTOMÁTICA" : "ACTIVAR DETECCIÓN AUTOMÁTICA"}</button>
          <button className="secondary-action" onClick={testRefineryOcr}>CAPTURAR Y PROCESAR AHORA</button>
          <button onClick={saveRefineryOcrConfig}>GUARDAR CONFIGURACIÓN</button>
        </div>
        <p className="telemetry-status" role="status">{refineryOcrStatus}</p>
        <div className="refinery-capture-diagnostics" role="status" aria-live="polite">{refineryCaptureDiagnostics}</div>
        <div className="refinery-process-statuses" aria-live="polite">
          <div className={`refinery-process-status is-${refineryQuoteState.status}`} role="status"><span className="refinery-process-dot" /><div><strong>FASE 1 · COTIZACIÓN</strong><span>{refineryQuoteState.message}</span></div></div>
          <div className={`refinery-process-status is-${refineryQueueState.status}`} role="status"><span className="refinery-process-dot" /><div><strong>FASE 2 · COLA DE REFINADO</strong><span>{refineryQueueState.message}</span></div></div>
        </div>
        {refineryOcrCapture && <div className="refinery-live-capture">
          <h4>ÚLTIMA CAPTURA DE LA INTERFAZ DE REFINERÍA</h4>
          <img src={refineryOcrCapture.imageDataUrl} alt="Último fotograma de la interfaz de refinería" style={{ display: "block", width: "100%", maxHeight: "480px", objectFit: "contain", background: "#080b10", borderRadius: "8px" }} />
          <small>{new Date(refineryOcrCapture.capturedAt).toLocaleString("es-ES")} · {refineryOcrCapture.framesRecognized}/{refineryOcrCapture.framesCaptured} fotogramas OCR · {refineryOcrCapture.width}×{refineryOcrCapture.height}</small>
        </div>}
        {refineryOcrPreview && <pre className="refinery-ocr-preview">{refineryOcrPreview}</pre>}
        <div className="ocr-file-test">
          <h4>PRUEBA OCR · IMÁGENES INDEPENDIENTES</h4>
          <p>Estas imágenes son distintas de las referencias usadas arriba para dibujar las regiones. Selecciona aquí dos capturas de prueba; se analizarán aplicando las coordenadas guardadas en el perfil de pantalla 1 y pantalla 2. No necesitas abrir Star Citizen.</p>
          <div className="pathbar"><strong>IMAGEN DE PRUEBA · PANTALLA 1</strong><button type="button" className="secondary-action" onClick={() => void chooseOcrTestImage("setup")}>SELECCIONAR IMAGEN 1…</button></div>
          <p className="telemetry-status">{ocrTestSetupPath ? ocrTestSetupPath.split(/[\\/]/).pop() : "Sin imagen de prueba 1 seleccionada"}</p>
          {ocrTestSetupUrl && <img src={ocrTestSetupUrl} alt="Imagen independiente de prueba OCR de pantalla 1" style={{display:"block",width:"100%",maxHeight:"220px",objectFit:"contain",background:"#080b10",borderRadius:"8px"}}/>}
          <div className="pathbar"><strong>IMAGEN DE PRUEBA · PANTALLA 2</strong><button type="button" className="secondary-action" onClick={() => void chooseOcrTestImage("confirmed")}>SELECCIONAR IMAGEN 2…</button></div>
          <p className="telemetry-status">{ocrTestConfirmedPath ? ocrTestConfirmedPath.split(/[\\/]/).pop() : "Sin imagen de prueba 2 seleccionada"}</p>
          {ocrTestConfirmedUrl && <img src={ocrTestConfirmedUrl} alt="Imagen independiente de prueba OCR de pantalla 2" style={{display:"block",width:"100%",maxHeight:"220px",objectFit:"contain",background:"#080b10",borderRadius:"8px"}}/>}
          <div className="ocr-actions"><button className="secondary-action" disabled={!ocrTestSetupPath || !ocrTestConfirmedPath} onClick={testOcrImageFile}>EJECUTAR PRUEBA OCR DE AMBAS IMÁGENES</button></div>
          <p className="telemetry-status" role="status">{ocrFileName ? ocrFileName + " · " : ""}{ocrFileStatus}</p>
          {ocrFilePreview && <pre className="refinery-ocr-preview">{ocrFilePreview}</pre>}
        </div>
        {refineryActivity && <div className="refinery-ocr-summary"><strong>SESIÓN DETECTADA · {refineryActivity.queues.length} WORK ORDER</strong><span>{refineryActivity.queues.filter(queue => queue.status === "processing").length} en proceso · {refineryActivity.queues.filter(queue => queue.status === "finished").length} finalizadas</span>{refineryActivity.queues.slice(-3).map(queue => <small key={queue.id}>COLA {queue.workOrderNumber} · {queue.timerText} · {queue.materials.map(material => material.material).join(", ")}</small>)}</div>}
      </div>
      <div className="settings-section">
        <h3>TELEMETRÍA DE STAR CITIZEN</h3>
        <p>Activa Game Telemetry en Opciones → Comms, FOIP, VR & Head Tracking y pega aquí la contraseña que muestra el juego. No actives Game Telemetry Actions.</p>
        <div className="pathbar"><input aria-label="Contraseña de telemetría" type="password" autoComplete="off" value={telemetryPassphrase} onChange={event => setTelemetryPassphrase(event.target.value)} placeholder="Contraseña de Game Telemetry"/><button onClick={saveTelemetry}>Guardar contraseña</button></div>
        <div className="telemetry-status-list">
          <p className={`telemetry-connection-status ${telemetryConfigured ? "is-connected" : "is-waiting"}`} role="status"><span className="telemetry-connection-dot" />{telemetryConfigured ? "Contraseña guardada" : "Contraseña no guardada"}</p>
          <p className={`telemetry-connection-status ${telemetryMessage.toLowerCase().includes("establecida") || telemetryMessage.toLowerCase().includes("conectada") ? "is-connected" : "is-waiting"}`} role="status"><span className="telemetry-connection-dot" />{telemetryMessage}{balance !== null ? ` · Saldo: ${format(balance)} UEC` : ""}</p>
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
      {section === "mineria_espacial" && <section className="panel refinery-activity-panel">
        <div className="panel-heading"><div><h3>ACTIVIDAD DE REFINADO</h3><p>{refineryActivity ? `${refineryActivity.queues.length} colas · ${refineryActivity.code} · sesión ${refineryActivity.status === "closed" ? "cerrada" : "abierta"}` : "Esperando una lectura OCR válida"}</p></div><span className="refinery-session-state">{!refineryActivity ? "ESPERANDO OCR" : refineryActivity.status === "closed" ? "SESIÓN FINALIZADA" : "SESIÓN EN CURSO"}</span></div>
        {refineryActivity?.queues.map(queue => {
          const remaining = getRefineryRemainingSeconds(queue, refineryClock);
          const expired = queue.status === "processing" && remaining <= 0;
          return <article className="refinery-queue-record" key={queue.id}>
            <div className="refinery-queue-heading"><strong>ORDEN {queue.workOrderNumber} · {refineryActivity?.code ?? refineryActivity?.id}</strong><span className={queue.status === "finished" ? "queue-state is-finished" : expired || queue.status === "awaiting_collection" ? "queue-state is-expired" : "queue-state is-processing"}>{queue.status === "finished" ? "RECOGIDA CONFIRMADA" : expired || queue.status === "awaiting_collection" ? "TIEMPO AGOTADO · PENDIENTE DE RECOGIDA" : "PROCESANDO"}</span></div>
            <div className="refinery-countdown-row"><strong>{queue.status === "finished" ? "COMPLETADA" : expired || queue.status === "awaiting_collection" ? "00:00" : formatRefineryCountdown(remaining)}</strong><span>{queue.status === "finished" ? "Orden recogida" : expired || queue.status === "awaiting_collection" ? "Esperando recogida en el juego" : "TIEMPO RESTANTE"}</span></div>
            <div className="refinery-queue-meta"><span>{queue.method || "Método no reconocido"}</span><span>{queue.location || "Ubicación no reconocida"}</span><span>{queue.selectedShip || "Nave no reconocida"}</span><span>Inicio: {formatTimestamp(queue.startedAt)}</span>{queue.totalCostUec != null && <span>PRECIO TOTAL: {formatUec(queue.totalCostUec)} UEC</span>}</div>
            <div className="refinery-material-table"><div className="refinery-material-row refinery-material-header"><span>MATERIAL</span><span>CALIDAD</span><span>CANTIDAD</span><span>PRODUCIR (cSCU)</span><span>PRODUCIR (SCU)</span></div>
              {queue.materials.flatMap((material,index) => {
                const breakdown = material.qualityBreakdown ?? [{quality:material.quality,quantityCscu:material.quantityCscu,yieldCscu:material.yieldCscu}];
                return breakdown.map((grade,gradeIndex) => <div className="refinery-material-row" key={material.material+index+"-"+gradeIndex}><strong>{material.material}</strong><span>{grade.quality??"—"}</span><span>{grade.quantityCscu==null?"—":grade.quantityCscu}</span><span>{grade.yieldCscu==null?"—":grade.yieldCscu}</span><span>{grade.yieldCscu==null?"—":Math.round(grade.yieldCscu/100)}</span></div>);
              })}
            </div>
          </article>;
        })}
        {!refineryActivity && <p className="refinery-demo-note">No hay una orden reconocida todavía. La actividad aparecerá aquí cuando el OCR detecte una orden en procesamiento.</p>}
      </section>}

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
        <div className="table-wrap"><table><thead><tr><th className="center-column">FECHA · HORA</th><th className="center-column">TIPO</th><th className="center-column">LUGAR</th><th className="center-column">MERCANCÍA</th><th className="numeric-column">CANTIDAD</th><th className="numeric-column">IMPORTE / SCU</th><th className="numeric-column">IMPORTE TOTAL</th>{section === "dashboard" && <th>CLASIFICAR</th>}<th className="imported-column">IMPORTADO</th>{currentImportSession && <th>IMPORTAR</th>}</tr></thead>
          <tbody>{pageEvents.map(event => <tr key={event.id}>
            <td className="timestamp-cell center-column"><span className="verification-state" title={event.verified ? "Transacción verificada mediante telemetría" : "Transacción detectada, sin verificación de telemetría"} aria-label={event.verified ? "Verificada" : "Sin verificar"}><span className={`verification-dot ${event.verified ? "is-verified" : "is-unverified"}`} aria-hidden="true" /></span>{formatTimestamp(event.timestamp)}</td>
            <td className="center-column"><span className={event.kind === "buy" ? "tag buy" : "tag sell"}>{event.kind === "buy" ? "COMPRA" : "VENTA"}</span></td>
            <td className="center-column">{event.location ?? event.terminalId ?? "—"}</td>
            <td className="commodity-cell center-column">{event.commodityGuid ? <>{commodityNames[event.commodityGuid]?.trim() || event.commodityName || "Mercancía desconocida"}<small className="guid-subline" title={event.commodityGuid}>{event.commodityGuid.slice(0, 8)}</small></> : "—"}</td>
            <td className="numeric-column">{format(event.scu)} <small>SCU</small></td><td className="numeric-column">{event.scu && event.amountUec !== null ? formatUec(event.amountUec / event.scu) : "—"} <small>UEC</small></td><td className="numeric-column">{formatUec(event.amountUec)} <small>UEC</small></td>
            {section === "dashboard" && <td><select className={`category-select ${importedEventIds.includes(event.id) && event.activityCategory && event.activityCategory !== "sin_clasificar" ? "is-validated" : ""}`} aria-label={`Clasificar transacción ${event.timestamp ?? event.id}`} value={event.activityCategory ?? "sin_clasificar"} disabled={importedEventIds.includes(event.id) && Boolean(event.activityCategory) && event.activityCategory !== "sin_clasificar"} onChange={eventTarget => updateCategory(event.id, eventTarget.target.value as ActivityCategory)}><option value="sin_clasificar">Sin clasificar</option>{CATEGORIES.map(category => <option key={category.value} value={category.value}>{category.label}</option>)}</select></td>}<td className="imported-column"><div className="imported-actions">{importedEventIds.includes(event.id) ? <><span className="imported-check" title="Transacción importada correctamente" aria-label="Importada">✓</span><button type="button" className="import-reset-button" title="Restablecer importación" aria-label="Restablecer importación" onClick={() => resetImportedEvent(event.id)}>↺</button></> : <span className="not-imported" aria-label="No importada">—</span>}</div></td>{currentImportSession && <td className="import-selection-cell">{importableEvents.some(candidate => candidate.id === event.id) ? (importedEventIds.includes(event.id) ? <span className="imported-check" title="Ya importada" aria-label="Ya importada">✓</span> : <input type="checkbox" aria-label={`Importar transacción ${event.timestamp ?? event.id}`} checked={Boolean(importSelection[event.id])} onChange={change => setImportSelection(current => ({...current,[event.id]:change.target.checked}))}/>) : "—"}</td>}
          </tr>)}</tbody></table>
          {visibleEvents.length > 0 && <div className="pagination" aria-label="Paginación del historial"><span>{(currentPage - 1) * PAGE_SIZE + 1}–{Math.min(currentPage * PAGE_SIZE, visibleEvents.length)} de {visibleEvents.length}</span><div><button disabled={currentPage === 1} onClick={() => setCurrentPage(page => Math.max(1, page - 1))}>Anterior</button><strong>Página {currentPage} de {totalPages}</strong><button disabled={currentPage === totalPages} onClick={() => setCurrentPage(page => Math.min(totalPages, page + 1))}>Siguiente</button></div></div>}
          {visibleEvents.length === 0 && <div className="empty">{section === "dashboard" ? "Todavía no hay transacciones detectadas. Se mostrarán aquí al recuperar el historial o detectar nuevas operaciones." : "Todavía no hay registros clasificados en esta actividad."}</div>}
        </div>
      </section>
      <footer>STARLIGHT CORPORATION <span>·</span> APP 0.4.17 <span>·</span> PROCESAMIENTO LOCAL</footer>
    </>}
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

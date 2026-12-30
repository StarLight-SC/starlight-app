export type RefineryQueueStatus = "processing" | "awaiting_collection" | "finished";

export interface RefineryMaterialLine {
  /** Material name as recognized from the in-game Work Order. */
  material: string;
  /** Displayed material quality. */
  quality: number | null;
  /** Original amount read from the selection panel, in cSCU. */
  quantityCscu?: number | null;
  /** Selection amount normalized to SCU (cSCU / 10). */
  quantityScu?: number | null;
  /** Expected refined yield retained for legacy OCR layouts. */
  yieldScu: number | null;
  /** Remaining amount shown in TO DO, normalized to SCU. */
  toDo: number | null;
  /** Completed amount shown in DONE, normalized to SCU. */
  done: number | null;
  /** Original OCR values in cSCU, retained for audit and recalculation. */
  yieldCscu?: number | null;
  toDoCscu?: number | null;
  doneCscu?: number | null;
  /** Separate refinery rows for the same material, split by quality. */
  qualityBreakdown?: Array<{ quality: number | null; quantityCscu?: number | null; quantityScu?: number | null; yieldScu: number | null; toDo: number | null; done: number | null; yieldCscu?: number | null; toDoCscu?: number | null; doneCscu?: number | null }>;
}

export interface RefineryQueueObservation {
  /** Shared identifier linking the setup quote to its confirmed queue. */
  operationId?: string;
  /** Work Order number displayed by the Processing panel. */
  workOrderNumber: string;
  /** True only when OCR recognizes the PROCESSING state. */
  processing: boolean;
  timerText: string | null;
  /** Processing method can be absent on the Processing screen. */
  method?: string | null;
  /** Refinery location recognized from the panel header. */
  location?: string | null;
  /** Ship selected in the materials-selection panel. */
  selectedShip?: string | null;
  /** All material rows belonging to this one Work Order. */
  materials: RefineryMaterialLine[];
  /** Total cost, if retained from the setup-stage OCR snapshot. */
  totalCostUec?: number | null;
}

export interface RefineryQueue {
  id: string;
  /** Same operation identifier carried by the quote and queue snapshots. */
  operationId?: string;
  workOrderNumber: string;
  method: string | null;
  location: string | null;
  selectedShip: string | null;
  totalCostUec: number | null;
  startedAt: string;
  finishedAt: string | null;
  timerText: string;
  remainingSeconds: number;
  /** Wall-clock anchor for the persisted countdown. */
  timerUpdatedAt: string;
  /** Original duration used to calculate progress. */
  durationSeconds: number;
  status: RefineryQueueStatus;
  materials: RefineryMaterialLine[];
}

export interface RefineryActivity {
  id: string;
  code: string;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  status: "open" | "closed";
  queues: RefineryQueue[];
  /** Current queue indexed by the in-game Work Order number. */
  activeWorkOrders: Record<string, string>;
}

export interface RefinerySaleCandidate {
  id: string;
  timestamp: string | null;
  commodityGuid?: string | null;
  commodityName: string | null;
  scu: number | null;
}

export type RefinerySaleMatch =
  | { status: "matched"; queueId: string; confidence: "exact" | "quantity-tolerance" }
  | { status: "ambiguous"; queueIds: string[] }
  | { status: "unmatched" };

export function parseRefineryTimer(value: string | null): number | null {
  if (!value) return null;
  const text = value.trim();
  const clock = /^(?:(\d{1,3}):)?([0-5]?\d):([0-5]\d)$/.exec(text);
  if (clock) {
    const hours = clock[1] === undefined ? 0 : Number(clock[1]);
    const minutes = Number(clock[2]);
    const seconds = Number(clock[3]);
    const total = hours * 3600 + minutes * 60 + seconds;
    return total > 0 ? total : null;
  }
  const labeled = /^(?:(\d{1,3})h\s*)?(?:(\d{1,2})m\s*)?(?:(\d{1,2})s)?$/i.exec(text);
  if (!labeled || !labeled.slice(1).some((part) => part !== undefined)) return null;
  const total = Number(labeled[1] ?? 0) * 3600 + Number(labeled[2] ?? 0) * 60 + Number(labeled[3] ?? 0);
  return total > 0 ? total : null;
}
function normalize(value: string): string {
  return value.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").trim().toLocaleLowerCase().replace(/\s+/g, " ");
}

function makeId(prefix: string): string {
  return `${prefix}-${globalThis.crypto.randomUUID()}`;
}

function copyMaterials(materials: RefineryMaterialLine[]): RefineryMaterialLine[] {
  return materials.map((material) => ({ ...material }));
}

function finishQueue(activity: RefineryActivity, queueId: string, finishedAt: string): void {
  const queue = activity.queues.find((item) => item.id === queueId);
  if (queue && queue.status !== "finished") {
    queue.status = "finished";
    queue.finishedAt = finishedAt;
  }
}

/**
 * Applies OCR observations for accepted Work Orders. SETUP observations must
 * be passed with processing=false and can never create an activity or queue.
 * Each Work Order is one queue, containing all its material lines.
 */
export function applyRefinerySnapshot(
  current: RefineryActivity | null,
  observations: RefineryQueueObservation[],
  observedAt = new Date().toISOString(),
): RefineryActivity | null {
  const valid = observations.flatMap((row) => {
    const remainingSeconds = parseRefineryTimer(row.timerText);
    if (!row.processing || remainingSeconds === null) return [];
    if (!row.workOrderNumber.trim() || row.materials.length === 0) return [];
    if (!row.materials.every((material) => material.material.trim())) return [];
    return [{ row, remainingSeconds }];
  });

  if (!current && valid.length === 0) return null;

  const activity: RefineryActivity = current
    ? {
        ...current,
        queues: current.queues.map((queue) => ({ ...queue, materials: copyMaterials(queue.materials) })),
        activeWorkOrders: { ...current.activeWorkOrders },
      }
    : {
        id: valid[0]?.row.operationId ?? makeId("REF"),
        code: "REF-" + observedAt.replace(/[-:TZ.]/g, "").slice(0, 14) + "-" + globalThis.crypto.randomUUID().slice(0, 6).toUpperCase(),
        createdAt: observedAt,
        updatedAt: observedAt,
        closedAt: null,
        status: "open",
        queues: [],
        activeWorkOrders: {},
      };
  if (activity.status === "closed") return activity;

  for (const { row, remainingSeconds } of valid) {
    const workOrderNumber = row.workOrderNumber.trim();
    const existingId = activity.activeWorkOrders[workOrderNumber];
    const existing = activity.queues.find((item) =>
      (row.operationId && item.operationId === row.operationId) || item.id === existingId
    );
    if (existing) {
      activity.activeWorkOrders[workOrderNumber] = existing.id;
      if (row.operationId) existing.operationId = row.operationId;
      existing.timerText=row.timerText!.trim(); existing.remainingSeconds=remainingSeconds; existing.timerUpdatedAt=observedAt;
      existing.durationSeconds=Math.max(existing.durationSeconds??remainingSeconds,remainingSeconds);
      for(const incoming of row.materials){
        const key=normalize(incoming.material); let target=existing.materials.find(item=>normalize(item.material)===key);
        if(!target){existing.materials.push({...incoming});continue;}
        const grades=target.qualityBreakdown??[{quality:target.quality,quantityCscu:target.quantityCscu,quantityScu:target.quantityScu,yieldScu:target.yieldScu,toDo:null,done:null,yieldCscu:target.yieldCscu}];
        const updates=incoming.qualityBreakdown??[{quality:incoming.quality,quantityCscu:incoming.quantityCscu,quantityScu:incoming.quantityScu,yieldScu:incoming.yieldScu,toDo:null,done:null,yieldCscu:incoming.yieldCscu}];
        for(const grade of updates){const prior=grades.find(item=>item.quality===grade.quality);if(!prior)grades.push({...grade});else{if(grade.quantityCscu!=null){prior.quantityCscu=grade.quantityCscu;prior.quantityScu=grade.quantityScu??prior.quantityScu;}if(grade.yieldCscu!=null){prior.yieldCscu=grade.yieldCscu;prior.yieldScu=grade.yieldScu;}}}
        target.qualityBreakdown=grades;target.quality=null;
        target.quantityCscu=grades.every(item=>item.quantityCscu==null)?null:grades.reduce((sum,item)=>sum+(item.quantityCscu??0),0);
        target.quantityScu=target.quantityCscu==null?null:Math.round(target.quantityCscu/100*100)/100;
        target.yieldCscu=grades.every(item=>item.yieldCscu==null)?null:grades.reduce((sum,item)=>sum+(item.yieldCscu??0),0);
        target.yieldScu=target.yieldCscu==null?null:Math.round(target.yieldCscu/100*100)/100;
      }
      if(row.method?.trim())existing.method=row.method.trim();if(row.location?.trim())existing.location=row.location.trim();if(row.selectedShip?.trim())existing.selectedShip=row.selectedShip.trim();if(row.totalCostUec!=null)existing.totalCostUec=row.totalCostUec;
      continue;
    }
    const queue: RefineryQueue = {
      id: makeId("QUEUE"),
      operationId: row.operationId ?? makeId("OP"),
      workOrderNumber,
      method: row.method?.trim() || null,
      location: row.location?.trim() || null,
      selectedShip: row.selectedShip?.trim() || null,
      totalCostUec: row.totalCostUec ?? null,
      startedAt: observedAt,
      finishedAt: null,
      timerText: row.timerText!.trim(),
      remainingSeconds,
      timerUpdatedAt: observedAt,
      durationSeconds: remainingSeconds,
      status: "processing",
      materials: copyMaterials(row.materials),
    };
    activity.queues.push(queue);
    activity.activeWorkOrders[workOrderNumber] = queue.id;
  }

  // A queue is finished only when the same Work Order is explicitly observed
  // outside PROCESSING. Missing/unreadable OCR rows do not imply completion.
  for (const row of observations) {
    const workOrderNumber = row.workOrderNumber.trim();
    if (!workOrderNumber || row.processing) continue;
    const queueId = activity.activeWorkOrders[workOrderNumber];
    if (!queueId) continue;
    finishQueue(activity, queueId, observedAt);
    delete activity.activeWorkOrders[workOrderNumber];
  }

  activity.updatedAt = observedAt;
  return activity;
}

export function getRefineryRemainingSeconds(queue: RefineryQueue, now = Date.now()): number {
  if (queue.status !== "processing") return 0;
  const anchor = Date.parse(queue.timerUpdatedAt || queue.startedAt);
  const elapsed = Number.isFinite(anchor) ? Math.max(0, Math.floor((now - anchor) / 1000)) : 0;
  return Math.max(0, queue.remainingSeconds - elapsed);
}

export function closeRefineryActivity(
  activity: RefineryActivity,
  closedAt = new Date().toISOString(),
): RefineryActivity {
  return {
    ...activity,
    status: "closed",
    closedAt,
    updatedAt: closedAt,
    activeWorkOrders: {},
    queues: activity.queues.map((queue) => ({
      ...queue,
      status: "finished",
      finishedAt: queue.finishedAt ?? closedAt,
    })),
  };
}

/**
 * Matches a sale only when one material line and its expected refined yield
 * identify exactly one queue. Ambiguous results remain unassigned.
 */
export function matchSaleToRefineryQueue(
  activity: RefineryActivity,
  sale: RefinerySaleCandidate,
  commodityNamesByGuid: Record<string, string> = {},
): RefinerySaleMatch {
  if ((!sale.commodityName && !sale.commodityGuid) || sale.scu === null || !Number.isFinite(sale.scu) || sale.scu <= 0) {
    return { status: "unmatched" };
  }
  const resolvedName = sale.commodityGuid ? commodityNamesByGuid[sale.commodityGuid] : sale.commodityName;
  if (!resolvedName) return { status: "unmatched" };
  const saleName = normalize(resolvedName);
  const saleTime = sale.timestamp ? Date.parse(sale.timestamp) : Number.NaN;
  const candidates = activity.queues.filter((queue) => {
    if (saleTime && Number.isFinite(saleTime) && Date.parse(queue.startedAt) > saleTime) return false;
    return queue.materials.some((material) => {
      if (normalize(material.material) !== saleName || material.yieldScu === null) return false;
      const tolerance = Math.max(0.01, material.yieldScu * 0.01);
      return Math.abs(material.yieldScu - sale.scu!) <= tolerance;
    });
  });
  if (candidates.length === 0) return { status: "unmatched" };
  if (candidates.length > 1) return { status: "ambiguous", queueIds: candidates.map((queue) => queue.id) };
  const matchedLine = candidates[0].materials.find((material) =>
    normalize(material.material) === saleName && material.yieldScu !== null
    && Math.abs(material.yieldScu - sale.scu!) <= Math.max(0.01, material.yieldScu * 0.01)
  )!;
  return {
    status: "matched",
    queueId: candidates[0].id,
    confidence: matchedLine.yieldScu === sale.scu ? "exact" : "quantity-tolerance",
  };
}

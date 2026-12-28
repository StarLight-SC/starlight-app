export type RefineryQueueStatus = "processing" | "finished";
export type RefineryQuantityUnit = "SCU" | "cSCU" | "units";

export interface RefineryQueueObservation {
  /** Stable visible queue position in the refinery screen. */
  slot: string;
  /** True only when OCR recognizes the explicit in-progress state. */
  activeIndicator: boolean;
  timerText: string | null;
  material: string | null;
  quantity: number | null;
  quantityUnit?: RefineryQuantityUnit;
  method: string | null;
}

export interface RefineryQueue {
  id: string;
  slot: string;
  material: string;
  quantity: number;
  quantityUnit: RefineryQuantityUnit;
  method: string;
  startedAt: string;
  finishedAt: string | null;
  timerText: string;
  remainingSeconds: number;
  status: RefineryQueueStatus;
}

export interface RefineryActivity {
  id: string;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  status: "open" | "closed";
  queues: RefineryQueue[];
  /** Current queue occupying each visible refinery slot. */
  activeSlots: Record<string, string>;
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
  const match = /^(?:(\\d{1,3}):)?([0-5]?\\d):([0-5]\\d)$/.exec(text);
  if (!match) return null;
  const hours = match[1] === undefined ? 0 : Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  const total = hours * 3600 + minutes * 60 + seconds;
  return total > 0 ? total : null;
}

function normalize(value: string): string {
  return value.normalize("NFKD").replace(/[\\u0300-\\u036f]/g, "").trim().toLocaleLowerCase().replace(/\\s+/g, " ");
}

function makeId(prefix: string): string {
  return `${prefix}-${globalThis.crypto.randomUUID()}`;
}

function finishQueue(activity: RefineryActivity, queueId: string, finishedAt: string): void {
  const queue = activity.queues.find((item) => item.id === queueId);
  if (queue && queue.status !== "finished") {
    queue.status = "finished";
    queue.finishedAt = finishedAt;
  }
}

/**
 * Applies one OCR snapshot to the current refinery session.
 * A queue is created only when the screen explicitly confirms processing and
 * a valid countdown plus its identifying fields are present.
 */
export function applyRefinerySnapshot(
  current: RefineryActivity | null,
  observations: RefineryQueueObservation[],
  observedAt = new Date().toISOString(),
): RefineryActivity | null {
  const valid = observations.flatMap((row) => {
    const remainingSeconds = parseRefineryTimer(row.timerText);
    if (!row.activeIndicator || remainingSeconds === null) return [];
    if (!row.slot.trim() || !row.material?.trim() || !row.method?.trim()) return [];
    if (row.quantity === null || !Number.isFinite(row.quantity) || row.quantity <= 0) return [];
    return [{ row, remainingSeconds }];
  });

  if (!current && valid.length === 0) return null;

  const activity: RefineryActivity = current
    ? { ...current, queues: current.queues.map((queue) => ({ ...queue })), activeSlots: { ...current.activeSlots } }
    : {
        id: makeId("REF"),
        createdAt: observedAt,
        updatedAt: observedAt,
        closedAt: null,
        status: "open",
        queues: [],
        activeSlots: {},
      };
  if (activity.status === "closed") return activity;

  for (const { row, remainingSeconds } of valid) {
    const slot = row.slot.trim();
    const material = row.material!.trim();
    const method = row.method!.trim();
    const quantityUnit = row.quantityUnit ?? "SCU";
    const existingId = activity.activeSlots[slot];
    const existing = activity.queues.find((item) => item.id === existingId);
    const sameQueue = existing
      && normalize(existing.material) === normalize(material)
      && existing.quantity === row.quantity
      && existing.quantityUnit === quantityUnit
      && normalize(existing.method) === normalize(method);

    if (sameQueue) {
      existing.timerText = row.timerText!.trim();
      existing.remainingSeconds = remainingSeconds;
      continue;
    }

    if (existing) finishQueue(activity, existing.id, observedAt);
    const queue: RefineryQueue = {
      id: makeId("QUEUE"),
      slot,
      material,
      quantity: row.quantity!,
      quantityUnit,
      method,
      startedAt: observedAt,
      finishedAt: null,
      timerText: row.timerText!.trim(),
      remainingSeconds,
      status: "processing",
    };
    activity.queues.push(queue);
    activity.activeSlots[slot] = queue.id;
  }

  // A slot is released only when OCR explicitly recognizes it as inactive.
  // Missing/unreadable rows do not imply completion.
  for (const row of observations) {
    const slot = row.slot.trim();
    if (!slot || row.activeIndicator) continue;
    const queueId = activity.activeSlots[slot];
    if (!queueId) continue;
    finishQueue(activity, queueId, observedAt);
    delete activity.activeSlots[slot];
  }

  activity.updatedAt = observedAt;
  return activity;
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
    activeSlots: {},
    queues: activity.queues.map((queue) => ({
      ...queue,
      status: "finished",
      finishedAt: queue.finishedAt ?? closedAt,
    })),
  };
}

function quantityAsScu(quantity: number, unit: RefineryQuantityUnit): number {
  if (unit === "cSCU") return quantity / 100;
  return quantity;
}

/**
 * Links a Game.log sale only when material and quantity identify one queue.
 * Ambiguous matches are deliberately left unassigned for manual review.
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
    if (normalize(queue.material) !== saleName) return false;
    if (saleTime && Number.isFinite(saleTime) && Date.parse(queue.startedAt) > saleTime) return false;
    const queueScu = quantityAsScu(queue.quantity, queue.quantityUnit);
    const tolerance = Math.max(0.01, queueScu * 0.01);
    return Math.abs(queueScu - sale.scu!) <= tolerance;
  });
  if (candidates.length === 0) return { status: "unmatched" };
  if (candidates.length > 1) return { status: "ambiguous", queueIds: candidates.map((queue) => queue.id) };
  const queue = candidates[0];
  const exact = quantityAsScu(queue.quantity, queue.quantityUnit) === sale.scu;
  return { status: "matched", queueId: queue.id, confidence: exact ? "exact" : "quantity-tolerance" };
}

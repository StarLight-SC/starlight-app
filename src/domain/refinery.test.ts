import { describe, expect, it } from "vitest";
import {
  applyRefinerySnapshot,
  closeRefineryActivity,
  matchSaleToRefineryQueue,
  parseRefineryTimer,
  type RefineryQueueObservation,
} from "./refinery";

const materials = [
  { material: "Gold", quality: 553, yieldScu: 56, toDo: 57, done: 0 },
  { material: "Savrilium", quality: 322, yieldScu: 241, toDo: 242, done: 0 },
  { material: "Savrilium", quality: 878, yieldScu: 96, toDo: 97, done: 0 },
];

const row = (overrides: Partial<RefineryQueueObservation> = {}): RefineryQueueObservation => ({
  workOrderNumber: "1",
  processing: true,
  timerText: "53m 35s",
  method: "Ferron Exchange",
  materials,
  totalCostUec: 8191,
  ...overrides,
});

describe("refinery OCR work-order lifecycle", () => {
  it("parses mm:ss and hh:mm:ss countdowns", () => {
    expect(parseRefineryTimer("12:30")).toBe(750);
    expect(parseRefineryTimer("53m 35s")).toBe(3215);
    expect(parseRefineryTimer("01:12:30")).toBe(4350);
    expect(parseRefineryTimer("1h 2m 3s")).toBe(3723);
    expect(parseRefineryTimer("00:00")).toBeNull();
    expect(parseRefineryTimer("consulting method")).toBeNull();
  });

  it("does not create an activity during SETUP, before a Work Order is accepted", () => {
    expect(applyRefinerySnapshot(null, [row({ processing: false })])).toBeNull();
    expect(applyRefinerySnapshot(null, [row({ timerText: null })])).toBeNull();
  });

  it("creates one queue per Work Order and preserves all material lines in it", () => {
    const activity = applyRefinerySnapshot(null, [row()], "2026-12-28T10:00:00.000Z")!;
    expect(activity.queues).toHaveLength(1);
    expect(activity.queues[0].workOrderNumber).toBe("1");
    expect(activity.queues[0].materials).toHaveLength(3);
    expect(activity.queues[0].materials[1].material).toBe("Savrilium");
    expect(activity.queues[0].totalCostUec).toBe(8191);
  });

  it("does not duplicate a Work Order across repeated OCR frames", () => {
    const first = applyRefinerySnapshot(null, [row()], "2026-12-28T10:00:00.000Z")!;
    const second = applyRefinerySnapshot(first, [row({ timerText: "53m 29s" })], "2026-12-28T10:00:06.000Z")!;
    expect(second.id).toBe(first.id);
    expect(second.queues).toHaveLength(1);
    expect(second.queues[0].remainingSeconds).toBe(3209);
  });

  it("links quote and queue snapshots by operation ID and updates one queue", () => {
    const operationId = "REF-OP-QUOTE-001";
    const quoteMatchedQueue = applyRefinerySnapshot(null, [row({ operationId })], "2026-12-28T10:00:00.000Z")!;
    const activityId = quoteMatchedQueue.id;
    expect(activityId).toBe(operationId);
    const updated = applyRefinerySnapshot(quoteMatchedQueue, [row({
      operationId, timerText: "52m 10s",
      materials: [{ ...materials[0], yieldCscu: 6100, yieldScu: 61 }]
    })], "2026-12-28T10:00:10.000Z")!;
    expect(updated.id).toBe(activityId);
    expect(updated.queues).toHaveLength(1);
    expect(updated.queues[0].operationId).toBe(operationId);
    expect(updated.queues[0].remainingSeconds).toBe(3130);
    expect(updated.queues[0].materials[0].yieldCscu).toBe(6100);
    expect(updated.queues[0].materials[0].yieldScu).toBe(61);
  });

  it("tracks multiple Work Orders independently inside the same activity", () => {
    const activity = applyRefinerySnapshot(null, [row(), row({ workOrderNumber: "2", materials: [materials[0]] })])!;
    expect(activity.queues).toHaveLength(2);
    expect(Object.keys(activity.activeWorkOrders)).toEqual(["1", "2"]);
  });

  it("does not finish a queue on a missing OCR frame, only on explicit inactive state", () => {
    const first = applyRefinerySnapshot(null, [row()], "2026-12-28T10:00:00.000Z")!;
    const unreadable = applyRefinerySnapshot(first, [], "2026-12-28T10:01:00.000Z")!;
    expect(unreadable.queues[0].status).toBe("processing");
    const finished = applyRefinerySnapshot(unreadable, [row({ processing: false, timerText: null })], "2026-12-28T10:02:00.000Z")!;
    expect(finished.queues[0].status).toBe("finished");
    expect(finished.queues[0].finishedAt).toBe("2026-12-28T10:02:00.000Z");
    expect(finished.activeWorkOrders["1"]).toBeUndefined();
  });

  it("keeps the activity open until explicitly closed", () => {
    const activity = applyRefinerySnapshot(null, [row()])!;
    expect(activity.status).toBe("open");
    const closed = closeRefineryActivity(activity, "2026-12-28T11:00:00.000Z");
    expect(closed.status).toBe("closed");
    expect(closed.queues[0].status).toBe("finished");
    expect(closed.closedAt).toBe("2026-12-28T11:00:00.000Z");
  });

  it("matches a later sale by material and expected yield, but leaves ambiguous matches unassigned", () => {
    const activity = applyRefinerySnapshot(null, [row()], "2026-12-28T10:00:00.000Z")!;
    const sale = { id: "sale-1", timestamp: "2026-12-28T11:00:00.000Z", commodityName: "Gold", scu: 56 };
    expect(matchSaleToRefineryQueue(activity, sale)).toMatchObject({ status: "matched", confidence: "exact" });
    const duplicate = applyRefinerySnapshot(activity, [row({ workOrderNumber: "2" })], "2026-12-28T10:05:00.000Z")!;
    expect(matchSaleToRefineryQueue(duplicate, sale).status).toBe("ambiguous");
  });
});

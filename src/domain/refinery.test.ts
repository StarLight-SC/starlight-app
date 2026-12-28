import { describe, expect, it } from "vitest";
import {
  applyRefinerySnapshot,
  closeRefineryActivity,
  matchSaleToRefineryQueue,
  parseRefineryTimer,
  type RefineryQueueObservation,
} from "./refinery";

const row = (overrides: Partial<RefineryQueueObservation> = {}): RefineryQueueObservation => ({
  slot: "1",
  activeIndicator: true,
  timerText: "12:30",
  material: "Quantanium",
  quantity: 8,
  quantityUnit: "SCU",
  method: "Ferron Exchange",
  ...overrides,
});

describe("refinery OCR queue lifecycle", () => {
  it("parses mm:ss and hh:mm:ss countdowns", () => {
    expect(parseRefineryTimer("12:30")).toBe(750);
    expect(parseRefineryTimer("01:12:30")).toBe(4350);
    expect(parseRefineryTimer("00:00")).toBeNull();
    expect(parseRefineryTimer("consulting method")).toBeNull();
  });

  it("does not create an activity while browsing methods or without a valid timer", () => {
    expect(applyRefinerySnapshot(null, [row({ activeIndicator: false })])).toBeNull();
    expect(applyRefinerySnapshot(null, [row({ timerText: null })])).toBeNull();
  });

  it("creates one activity and does not duplicate a queue across repeated OCR frames", () => {
    const first = applyRefinerySnapshot(null, [row()], "2026-12-28T10:00:00.000Z")!;
    const second = applyRefinerySnapshot(first, [row({ timerText: "12:24" })], "2026-12-28T10:00:06.000Z")!;
    expect(second.id).toBe(first.id);
    expect(second.queues).toHaveLength(1);
    expect(second.queues[0].remainingSeconds).toBe(744);
  });

  it("tracks multiple queue slots independently inside the same activity", () => {
    const activity = applyRefinerySnapshot(null, [row(), row({ slot: "2", material: "Bexalite", quantity: 4 })])!;
    expect(activity.queues).toHaveLength(2);
    expect(Object.keys(activity.activeSlots)).toEqual(["1", "2"]);
  });

  it("finishes a queue only when its slot is explicitly observed inactive", () => {
    const first = applyRefinerySnapshot(null, [row()], "2026-12-28T10:00:00.000Z")!;
    const unreadable = applyRefinerySnapshot(first, [], "2026-12-28T10:01:00.000Z")!;
    expect(unreadable.queues[0].status).toBe("processing");
    const finished = applyRefinerySnapshot(unreadable, [row({ activeIndicator: false, timerText: null })], "2026-12-28T10:02:00.000Z")!;
    expect(finished.queues[0].status).toBe("finished");
    expect(finished.queues[0].finishedAt).toBe("2026-12-28T10:02:00.000Z");
    expect(finished.activeSlots["1"]).toBeUndefined();
  });

  it("keeps a completed queue in the activity history when a new queue uses its slot", () => {
    const first = applyRefinerySnapshot(null, [row()], "2026-12-28T10:00:00.000Z")!;
    const next = applyRefinerySnapshot(first, [row({ material: "Bexalite", quantity: 4 })], "2026-12-28T10:10:00.000Z")!;
    expect(next.queues).toHaveLength(2);
    expect(next.queues[0].status).toBe("finished");
    expect(next.queues[1].status).toBe("processing");
  });

  it("keeps the activity open until explicitly closed", () => {
    const activity = applyRefinerySnapshot(null, [row()])!;
    expect(activity.status).toBe("open");
    const closed = closeRefineryActivity(activity, "2026-12-28T11:00:00.000Z");
    expect(closed.status).toBe("closed");
    expect(closed.queues[0].status).toBe("finished");
    expect(closed.closedAt).toBe("2026-12-28T11:00:00.000Z");
  });

  it("matches a later sale by material and quantity, but leaves ambiguous matches unassigned", () => {
    const activity = applyRefinerySnapshot(null, [row()], "2026-12-28T10:00:00.000Z")!;
    const sale = { id: "sale-1", timestamp: "2026-12-28T11:00:00.000Z", commodityName: "Quantanium", scu: 8 };
    expect(matchSaleToRefineryQueue(activity, sale)).toMatchObject({ status: "matched", confidence: "exact" });
    const duplicateQueue = applyRefinerySnapshot(activity, [row({ slot: "2" })], "2026-12-28T10:05:00.000Z")!;
    expect(matchSaleToRefineryQueue(duplicateQueue, sale).status).toBe("ambiguous");
  });
});

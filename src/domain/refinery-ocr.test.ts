import { describe, expect, it } from "vitest";
import { parseRefineryOcrText } from "./refinery-ocr";

const processingScreen = `
REFINEMENT CENTER
PROCESSING WORK ORDER 1
DETAILS
MATERIALS YIELDED (SCU) QUALITY YIELD TO DO DONE
GOLD 553 56 57 0
SAVRILIUM 322 241 242 0
SAVRILIUM 878 96 97 0
PROCESSING
TIME REMAINING
53m 35s
`;

describe("refinery OCR text parser", () => {
  it("recognizes an accepted processing order and all its material rows", () => {
    expect(parseRefineryOcrText(processingScreen)).toMatchObject({
      workOrderNumber: "1",
      processing: true,
      timerText: "53m 35s",
      materials: [
        { material: "GOLD", quality: 553, yieldScu: 56, toDo: 57, done: 0 },
        { material: "SAVRILIUM", quality: 322, yieldScu: 241, toDo: 242, done: 0 },
        { material: "SAVRILIUM", quality: 878, yieldScu: 96, toDo: 97, done: 0 },
      ],
    });
  });

  it("does not create an observation from the SETUP screen", () => {
    expect(parseRefineryOcrText("SETUP WORK ORDER 0 PROCESSING TIME 53m 38s")).toBeNull();
  });

  it("rejects incomplete processing frames without material rows", () => {
    expect(parseRefineryOcrText("PROCESSING WORK ORDER 1 TIME REMAINING 53m 35s")).toBeNull();
  });
});

import type { RefineryQueueObservation } from "./refinery";

function cleanLine(value: string): string {
  return value.replace(/[|]/g, "I").replace(/\s+/g, " ").trim();
}

function parseTimer(text: string): string | null {
  const match = text.match(/\b(?:(?:\d{1,2}h\s*)?(?:\d{1,2}m\s*)?\d{1,2}s|\d{1,3}:\d{2}(?::\d{2})?)\b/i);
  return match?.[0]?.trim() ?? null;
}

function parseWorkOrder(text: string): string | null {
  const match = text.match(/WORK\s*ORDER\s*[:#-]?\s*(\d{1,3})/i);
  return match?.[1] ?? null;
}

/**
 * Parses the English Refinement Center PROCESSING panel. It deliberately
 * requires both the PROCESSING label and a Work Order countdown so SETUP
 * screens and incomplete OCR frames cannot create a queue.
 */
export function parseRefineryOcrText(text: string): RefineryQueueObservation | null {
  const lines = text.split(/\r?\n/).map(cleanLine).filter(Boolean);
  const joined = lines.join(" ");
  const processingHeader = lines.find(line => /^PROCESSING\s+WORK\s*ORDER\s*[:#-]?\s*\d{1,3}$/i.test(line));
  if (!processingHeader) return null;
  const workOrderNumber = parseWorkOrder(processingHeader);
  if (!workOrderNumber) return null;

  const timerLineIndex = lines.findIndex(line => /TIME\s+REMAINING/i.test(line));
  const timerText = timerLineIndex >= 0
    ? parseTimer(lines.slice(timerLineIndex, timerLineIndex + 3).join(" "))
    : parseTimer(joined);
  if (!timerText) return null;

  const materials: RefineryQueueObservation["materials"] = [];
  const rowPattern = /^(.+?)\s+(\d{1,4})\s+(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)$/;
  for (const line of lines) {
    const match = rowPattern.exec(line);
    if (!match) continue;
    const material = match[1].replace(/^(?:[-•*]\s*)/, "").trim();
    if (!material || /^(MATERIALS|QUALITY|YIELD|TO DO|DONE|MATERIALS YIELDED)/i.test(material)) continue;
    materials.push({
      material,
      quality: Number(match[2]),
      yieldScu: Number(match[3]),
      toDo: Number(match[4]),
      done: Number(match[5]),
    });
  }
  if (!materials.length) return null;

  return {
    workOrderNumber,
    processing: true,
    timerText,
    materials,
  };
}

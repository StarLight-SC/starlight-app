import type { RefineryQueueObservation } from "./refinery";

function cleanLine(value: string): string {
  return value.replace(/[|]/g, "I").replace(/\s+/g, " ").trim();
}

function parseTimer(text: string): string | null {
  const match = text.match(/\b(?:(?:\d{1,2}h\s*)?(?:\d{1,2}m\s*)?\d{1,2}s|\d{1,3}:\d{2}(?::\d{2})?)\b/i);
  return match?.[0]?.trim() ?? null;
}

function parseWorkOrder(text: string): string | null {
  // English: WORK ORDER 1. Spanish: ORDEN DE 1 / ORDEN DE TRABAJO 1.
  // Requiring a number immediately after the label avoids matching
  // "ORDEN DE TRABAJO COMPLETADA".
  const match = text.match(/(?:WORK\s*ORDER|ORDEN\s+DE(?:\s+TRABAJO)?)(?:\s*[:#-]?\s*)(\d{1,3})(?!\d)/i);
  return match?.[1] ?? null;
}

/**
 * Parses the Refinement Center in English or Spanish.
 * State, work-order and timer labels are searched in the full OCR text because
 * Windows OCR may concatenate the panel into a single paragraph.
 */
export function parseRefineryOcrText(text: string): RefineryQueueObservation | null {
  const lines = text.split(/\r?\n/).map(cleanLine).filter(Boolean);
  const joined = lines.join(" ");

  const isProcessing = /\b(?:PROCESSING|PROCESANDO)\b/i.test(joined);
  if (!isProcessing) return null;

  const workOrderNumber = parseWorkOrder(joined);
  if (!workOrderNumber) return null;

  const timerLabel = /(?:TIME\s+REMAINING|TIEMPO\s+RESTANTE)/i;
  const timerMatch = timerLabel.exec(joined);
  const timerText = timerMatch
    ? parseTimer(joined.slice(timerMatch.index + timerMatch[0].length).slice(0, 48))
    : null;
  if (!timerText) return null;

  const materials: RefineryQueueObservation["materials"] = [];
  const rowPattern = /^(.+?)\s+(\d{1,4})\s+(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)$/;
  for (const line of lines) {
    const match = rowPattern.exec(line);
    if (!match) continue;
    const material = match[1].replace(/^(?:[-•*]\s*)/, "").trim();
    if (!material || /^(MATERIALS|MATERIALES|QUALITY|CALIDAD|YIELD|RENDIMIENTO|TO DO|POR HACER|DONE|HECHO|MATERIALS YIELDED|MATERIALES PRODUCIDOS)/i.test(material)) continue;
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

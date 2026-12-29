import type { RefineryQueueObservation, RefineryMaterialLine } from "./refinery";

function cleanLine(value: string): string {
  return value.replace(/[|]/g, "I").replace(/\s+/g, " ").trim();
}

function parseTimer(text: string): string | null {
  const match = text.match(/\b(?:(?:\d{1,2}h\s*)?(?:\d{1,2}m\s*)?\d{1,2}s|\d{1,3}:\d{2}(?::\d{2})?)\b/i);
  return match?.[0]?.trim() ?? null;
}

function parseWorkOrder(text: string): string | null {
  const match = text.match(/(?:WORK\s*ORDER|ORDEN\s+DE(?:\s+TRABAJO)?)(?:\s*[:#-]?\s*)(\d{1,3})(?!\d)/i);
  return match?.[1] ?? null;
}

function normalizeMaterial(value: string): string {
  return value.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLocaleLowerCase().replace(/\s+/g, " ").trim();
}

function parseMaterials(joined: string): RefineryMaterialLine[] {
  // OCR often flattens the complete table into one line. Each material row
  // ends with four numeric columns: quality, yield, to-do and done.
  const rowPattern = /([A-ZÁÉÍÓÚÜÑ][A-ZÁÉÍÓÚÜÑ0-9 .()_-]{1,32}?\s*\[(?:FBR|RMC|BEX|HFP|CRU|ARC|MIC|GEO)\])\s+(\d{1,4})\s+(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)/gi;
  const grouped = new Map<string, RefineryMaterialLine>();
  for (const match of joined.matchAll(rowPattern)) {
    const material = match[1].replace(/\s+/g, " ").trim();
    const quality = Number(match[2]);
    const yieldScu = Number(match[3]);
    const toDo = Number(match[4]);
    const done = Number(match[5]);
    const key = normalizeMaterial(material.replace(/\s*\[[^\]]+\]$/, ""));
    const row = { quality, yieldScu, toDo, done };
    const existing = grouped.get(key);
    if (existing) {
      existing.qualityBreakdown = [...(existing.qualityBreakdown ?? [{ quality: existing.quality, yieldScu: existing.yieldScu, toDo: existing.toDo, done: existing.done }]), row];
      existing.yieldScu = (existing.yieldScu ?? 0) + yieldScu;
      existing.toDo = (existing.toDo ?? 0) + toDo;
      existing.done = (existing.done ?? 0) + done;
    } else {
      grouped.set(key, { material: material.replace(/\s*\[[^\]]+\]$/, "").trim(), quality, yieldScu, toDo, done });
    }
  }
  return [...grouped.values()];
}

/** Parses refinery panels in English or Spanish, including flattened OCR output. */
export function parseRefineryOcrText(text: string): RefineryQueueObservation | null {
  const lines = text.split(/\r?\n/).map(cleanLine).filter(Boolean);
  const joined = lines.join(" ");
  const workOrderNumber = parseWorkOrder(joined);
  if (!workOrderNumber) return null;

  const isProcessing = /\b(?:PROCESSING|PROCESANDO)\b/i.test(joined);
  const isFinished = /\b(?:TERMINADO|COMPLETADO|FINISHED|COMPLETED)\b/i.test(joined);
  if (!isProcessing && !isFinished) return null;

  const locationMatch = joined.match(/\b((?:HUR|ARC|CRU|MIC|PYR|MIC-L|MIC-R)[ -]?L?\d?\s+(?:ESTACI[ÓO]N|STATION)\s+[A-ZÁÉÍÓÚÜÑ][A-ZÁÉÍÓÚÜÑ -]{2,40})/i);
  const location = locationMatch?.[1]?.replace(/\s+/g, " ").trim() ?? null;

  if (isFinished) {
    return { workOrderNumber, processing: false, timerText: null, location, materials: [] };
  }

  const timerLabel = /(?:TIME\s+REMAINING|TIEMPO\s+RESTANTE)/i;
  const timerMatch = timerLabel.exec(joined);
  const timerText = timerMatch
    ? parseTimer(joined.slice(timerMatch.index + timerMatch[0].length).slice(0, 48))
    : null;
  if (!timerText) return null;

  const materials = parseMaterials(joined);
  if (!materials.length) return null;
  return { workOrderNumber, processing: true, timerText, location, materials };
}

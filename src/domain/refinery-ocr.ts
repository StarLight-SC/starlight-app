import type { RefineryQueueObservation, RefineryMaterialLine } from "./refinery";

function cleanLine(value: string): string {
  return value.replace(/[|]/g, "I").replace(/\s+/g, " ").trim();
}

function parseTimer(text: string): string | null {
  const match = text.match(/\b(?:(?:\d{1,2}h\s*)?(?:\d{1,2}m\s*)?\d{1,2}s|\d{1,3}:\d{2}(?::\d{2})?)\b/i);
  return match?.[0]?.trim() ?? null;
}

function parseWorkOrder(text: string): string | null {
  const match = text.match(/(?:WORK\s*ORDER|ORDEN\s+DE(?:\s+TRABAJO)?(?:\s+(?:PROCESSING|PROCESANDO))?)(?:\s*[:#-]?\s*)(\d{1,3})(?!\d)/i);
  return match?.[1] ?? null;
}

function normalizeMaterial(value: string): string {
  return value.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLocaleLowerCase().replace(/\s+/g, " ").trim();
}

function parseMaterials(joined: string, lines: string[]): RefineryMaterialLine[] {
  const grouped = new Map<string, RefineryMaterialLine>();
  const addRow = (rawName: string, values: number[]) => {
    const material = rawName.replace(/\s*\[(?:FBR|RMC|BEX|HFP|CRU|ARC|MIC|GEO)\]$/i, "").replace(/\s+/g, " ").trim();
    if (!material || values.length !== 4) return;
    const [quality, yieldScu, toDo, done] = values;
    const key = normalizeMaterial(material);
    const row = { quality, yieldScu, toDo, done };
    const existing = grouped.get(key);
    if (existing) {
      existing.qualityBreakdown = [...(existing.qualityBreakdown ?? [{ quality: existing.quality, yieldScu: existing.yieldScu, toDo: existing.toDo, done: existing.done }]), row];
      existing.quality = null;
      existing.yieldScu = (existing.yieldScu ?? 0) + yieldScu;
      existing.toDo = (existing.toDo ?? 0) + toDo;
      existing.done = (existing.done ?? 0) + done;
    } else {
      grouped.set(key, { material, quality, yieldScu, toDo, done });
    }
  };

  // In flattened Spanish OCR, refinery rows have a grade code after the
  // material name. Keep the match short so table headings are not absorbed.
  const flatPattern = /([A-ZÁÉÍÓÚÜÑ][A-ZÁÉÍÓÚÜÑ0-9_-]{2,}\s*\[(?:FBR|RMC|BEX|HFP|CRU|ARC|MIC|GEO)\])\s+(\d{1,4})\s+(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)/gi;
  for (const match of joined.matchAll(flatPattern)) addRow(match[1], match.slice(2).map(Number));

  // English UI/test output can preserve one material row per OCR line and
  // omit grade codes entirely.
  if (grouped.size === 0) {
    const linePattern = /^(.+?)\s+(\d{1,4})\s+(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)$/;
    for (const line of lines) {
      const match = line.match(linePattern);
      if (!match) continue;
      const name = match[1].replace(/\[(?:FBR|RMC|BEX|HFP|CRU|ARC|MIC|GEO)\]/gi, "").trim();
      if (/^(MATERIALS|MATERIALES|QUALITY|CALIDAD|YIELD|RENDIMIENTO|TO DO|POR HACER|DONE|HECHO)/i.test(name)) continue;
      addRow(name, match.slice(2).map(Number));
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
  if (!timerLabel.test(joined)) return null;
  const timerText = parseTimer(joined);
  if (!timerText) return null;

  const materials = parseMaterials(joined, lines);
  if (!materials.length) return null;
  return { workOrderNumber, processing: true, timerText, location, materials };
}

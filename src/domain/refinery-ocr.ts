import type { RefineryQueueObservation, RefineryMaterialLine } from "./refinery";

function cleanLine(value: string): string {
  return value.replace(/[|]/g, "I").replace(/\s+/g, " ").trim();
}

function parseTimer(text: string): string | null {
  const match = text.match(/\b(?:(?:\d{1,2}h\s*)?(?:\d{1,2}m\s*)?\d{1,2}s|\d{1,3}:\d{2}(?::\d{2})?)\b/i);
  return match?.[0]?.trim() ?? null;
}

function parseWorkOrder(text: string): string | null {
  // Prefer the identifier attached to the live processing panel. The earlier
  // setup panel can contain "ORDEN DE 0" and must not win the match.
  const processing = text.match(/(?:PROCESSING|PROCESANDO)\s+(?:WORK\s*ORDER|ORDEN\s+DE(?:\s+TRABAJO)?)?\s*[:#-]?\s*(\d{1,3})(?!\d)/i);
  if (processing) return processing[1];
  const explicit = text.match(/(?:WORK\s*ORDER|ORDEN\s+DE(?:\s+TRABAJO)?)(?:\s*[:#-]?\s*)(\d{1,3})(?!\d)/i);
  return explicit?.[1] ?? null;
}

function normalizeMaterial(value: string): string {
  return value.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLocaleLowerCase().replace(/\s+/g, " ").trim();
}

function parseMaterials(joined: string, lines: string[]): RefineryMaterialLine[] {
  const grouped = new Map<string, RefineryMaterialLine>();
  const addRow = (rawName: string, values: number[]) => {
    const material = rawName.replace(/^(?:(?:CALIDAD|QUALITY|CANTIDAD|QUANT(?:ITY)?|PRODUC(?:IR)?|YIELD|REFINA)\s+)+/i, "").replace(/\s*\[(?:FBR|RMC|BEX|HFP|CRU|ARC|MIC|GEO)\]$/i, "").replace(/\s+/g, " ").trim();
    if (!material) return;
    // Inert material is refinery waste/capacity usage, not a processable ore.
    if (/^(?:MATERIAL\s+INERTE|INERT\s+MATERIAL)$/i.test(material)) return;
    const key = normalizeMaterial(material);
    const existing = grouped.get(key);
    // Selection panel: QUALITY, AMOUNT (cSCU), EXPECTED PRODUCTION (cSCU).
    // The game's input amount uses 10 cSCU per SCU; produced yield uses 100 cSCU per SCU.
    if (values.length === 3) {
      const [quality, quantityCscu, producedCscu] = values;
      const quantityScu = Math.round((quantityCscu / 10) * 100) / 100;
      const yieldScu = Math.round((producedCscu / 100) * 100) / 100;
      const row = { quality, quantityCscu, quantityScu, yieldScu, toDo: null, done: null, yieldCscu: producedCscu };
      if (existing) {
        existing.qualityBreakdown = [...(existing.qualityBreakdown ?? [{ quality: existing.quality, quantityCscu: existing.quantityCscu, quantityScu: existing.quantityScu, yieldScu: existing.yieldScu, toDo: existing.toDo, done: existing.done, yieldCscu: existing.yieldCscu }]), row];
        existing.quality = null;
        existing.quantityCscu = (existing.quantityCscu ?? 0) + quantityCscu;
        existing.quantityScu = Math.round(((existing.quantityScu ?? 0) + quantityScu) * 100) / 100;
        existing.yieldScu = Math.round(((existing.yieldScu ?? 0) + yieldScu) * 100) / 100;
        existing.yieldCscu = (existing.yieldCscu ?? 0) + producedCscu;
      } else {
        grouped.set(key, { material, quality, quantityCscu, quantityScu, yieldScu, toDo: null, done: null, yieldCscu: producedCscu });
      }
      return;
    }
    // Legacy processing screen: QUALITY, YIELD, TO DO, DONE.
    if (values.length === 4) {
      const [quality, yieldCscu, toDoCscu, doneCscu] = values;
      // The confirmed processing panel reports these amounts in centi-SCU.
      // Keep source integers but expose normalized SCU to the activity/sale matcher.
      const yieldScu = Math.round((yieldCscu / 100) * 100) / 100;
      const toDo = Math.round((toDoCscu / 100) * 100) / 100;
      const done = Math.round((doneCscu / 100) * 100) / 100;
      const row = { quality, yieldScu, toDo, done, yieldCscu, toDoCscu, doneCscu };
      if (existing) {
        existing.qualityBreakdown = [...(existing.qualityBreakdown ?? [{ quality: existing.quality, yieldScu: existing.yieldScu, toDo: existing.toDo, done: existing.done, yieldCscu: existing.yieldCscu, toDoCscu: existing.toDoCscu, doneCscu: existing.doneCscu }]), row];
        existing.quality = null;
        existing.yieldScu = Math.round(((existing.yieldScu ?? 0) + yieldScu) * 100) / 100;
        existing.toDo = Math.round(((existing.toDo ?? 0) + toDo) * 100) / 100;
        existing.done = Math.round(((existing.done ?? 0) + done) * 100) / 100;
        existing.yieldCscu = (existing.yieldCscu ?? 0) + yieldCscu;
        existing.toDoCscu = (existing.toDoCscu ?? 0) + toDoCscu;
        existing.doneCscu = (existing.doneCscu ?? 0) + doneCscu;
      } else {
        grouped.set(key, { material, quality, yieldScu, toDo, done, yieldCscu, toDoCscu, doneCscu });
      }
    }
  };

  const producedLayout = /MATERIALES\s+PRODUCIDOS|MATERIALS\s+YIELDED/i.test(joined);
  const selectedLayout = /MATERIALES?\s+SELECCIONADOS/i.test(joined);

  if (producedLayout) {
    // Confirmed Work Order view: MATERIAL, QUALITY, YIELD, TO DO, DONE.
    // The material name is read from the same reconstructed visual row as its
    // four numeric columns; repeated grades are grouped but retained in breakdown.
    const start = lines.findIndex(line => /MATERIALES?\s+PRODUCIDOS|MATERIALS\s+YIELDED/i.test(line));
    const end = lines.findIndex((line, index) => index > start &&
      /^(?:PRODUCIR|TIEMPO\s+RESTANTE|TIME\s+REMAINING|SELECCIONE|SELECT|DETENER|STOP|RECOGER|COLLECT)/i.test(line));
    const section = start >= 0 ? lines.slice(start + 1, end > start ? end : undefined) : [];
    const rowPattern = /^(.+?)\s+(\d{1,4})\s+(\d+(?:[.,]\d+)?)\s+(\d+(?:[.,]\d+)?)\s+(\d+(?:[.,]\d+)?)$/i;
    for (const line of section) {
      const match = line.match(rowPattern);
      if (!match) continue;
      const name = match[1].replace(/^(?:CALIDAD|QUALITY|PRODUCIR|YIELD|HACER|TO\s*DO|HECHO|DONE)\s+/i, "").trim();
      if (/^(MATERIALES?|PRODUCIDOS?|CALIDAD|QUALITY|YIELD|HACER|HECHO)$/i.test(name)) continue;
      addRow(name, match.slice(2).map(value => Number(value.replace(",", "."))));
    }
    // Flattened fallback: only recognize known ore labels and explicit inert rows.
    if (grouped.size === 0) {
      const rowPatternFlat = /((?:LARANITE|TUNGSTENO|TUNGSTEN|GOLD|ORO|SAVRILIUM|QUANTANIUM|QUANT|CORUNDUM|CORINDON|TARANITE|COBRE|COPPER|MATERIAL\s+INERTE)(?:\s*\([^)]*\))?\s*\[(?:FBR|RMC|BEX|HFP|CRU|ARC|MIC|GEO)\]|MATERIAL\s+INERTE)\s+(\d{1,4})\s+(\d+(?:[.,]\d+)?)\s+(\d+(?:[.,]\d+)?)\s+(\d+(?:[.,]\d+)?)/gi;
      for (const match of joined.matchAll(rowPatternFlat)) {
        addRow(match[1], match.slice(2).map(value => Number(value.replace(",", "."))));
      }
    }
  } else if (selectedLayout) {
    // Selection/setup table: MATERIAL, QUALITY, AMOUNT (cSCU), YIELD.
    const start = lines.findIndex(line => /MATERIALES?\s+SELECCIONADOS/i.test(line));
    const end = lines.findIndex((line, index) => index > start && /PRECIO\s+TOTAL/i.test(line));
    const sectionLines = start >= 0 ? lines.slice(start + 1, end > start ? end : undefined) : [];
    const rowPattern = /^(.+?)\s+(\d{1,4})\s+(\d{1,4})\s+(\d{1,4})$/i;
    for (const line of sectionLines) {
      const match = line.match(rowPattern);
      if (!match) continue;
      const name = match[1].replace(/^(?:CALIDAD|QUALITY|CANTIDAD|QUANT(?:ITY)?|PRODUC(?:IR)?|YIELD|REFINA)\s+/i, "").trim();
      if (/^(MATERIALES?|SELECCIONADOS?|CALIDAD|CANTIDAD|PRODUC|REFINA|PRECIO|TOTAL)$/i.test(name)) continue;
      addRow(name, match.slice(2).map(Number));
    }
    if (grouped.size === 0 && start < 0) {
      for (const line of lines) {
        const match = line.match(rowPattern);
        if (!match) continue;
        const name = match[1].trim();
        if (/\[(?:FBR|RMC|BEX|HFP|CRU|ARC|MIC|GEO)\]/i.test(name) || /^MATERIAL\s+INERTE$/i.test(name)) {
          addRow(name, match.slice(2).map(Number));
        }
      }
    }
    if (grouped.size === 0) {
      const materialSection = (joined.split(/\bMATERIALES?\s+SELECCIONADOS\b/i).slice(1).join(" ") || "")
        .split(/\bPRECIO\s+TOTAL\b/i)[0] ?? "";
      const flatRow = /((?:[A-ZÁÉÍÓÚÜÑ][A-ZÁÉÍÓÚÜÑ0-9 .()_-]{1,35}?(?:\s*\[(?:FBR|RMC|BEX|HFP|CRU|ARC|MIC|GEO)\])?|MATERIAL\s+INERTE))\s+(\d{1,4})\s+(\d{1,4})\s+(\d{1,4})(?=\s|$)/gi;
      for (const match of materialSection.matchAll(flatRow)) addRow(match[1].trim(), match.slice(2).map(Number));
    }
  } else {
    const flatPattern = /([A-ZÁÉÍÓÚÜÑ][A-ZÁÉÍÓÚÜÑ0-9_-]{2,}\s*\[(?:FBR|RMC|BEX|HFP|CRU|ARC|MIC|GEO)\])\s+(\d{1,4})\s+(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)/gi;
    for (const match of joined.matchAll(flatPattern)) addRow(match[1], match.slice(2).map(Number));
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
  }
  return [...grouped.values()];
}

/** Parses refinery panels in English or Spanish, including flattened OCR output. */
export function parseRefineryOcrText(text: string): RefineryQueueObservation | null {
  const lines = text.split(/\r?\n/).map(cleanLine).filter(Boolean);
  const joined = lines.join(" ");
  const workOrderNumber = parseWorkOrder(joined) ?? (joined.match(/(?:PROCESANDO|PROCESSING)\s+(\d{1,3})\b/i)?.[1] ?? null);
  if (!workOrderNumber) return null;

  const isProcessing = /\b(?:PROCESSING|PROCESANDO)\b/i.test(joined);
  const isFinished = /\b(?:TERMINADO|COMPLETADO|FINISHED|COMPLETED)\b/i.test(joined);
  if (!isProcessing && !isFinished) return null;

  const methodMatch = joined.match(/(?:Intercambio de Ferron|Ferron Exchange)/i);
  const costMatch = joined.match(/(?:PRECIO\s+TOTAL|TOTAL\s+PRICE)\s*([\d.,]+)/i);
  const totalCostUec = costMatch ? Number(costMatch[1].replace(/\.(?=\d{3}(?:\D|$))/g, "").replace(",", ".")) : null;
  const locationMatch = joined.match(/\b((?:HUR|ARC|CRU|MIC|PYR|MIC-L|MIC-R)[ -]?L?\d?\s+(?:ESTACI[ÓO]N|STATION)\s+[A-ZÁÉÍÓÚÜÑ][A-ZÁÉÍÓÚÜÑ /-]{2,40}?)(?=\s*(?:\/|M[ÓO]DULO\b|MODULE\b|CENTRO\s+DE\s+REFINAMIENTO\b)|$)/i);
  const location = locationMatch?.[1]?.replace(/\s+/g, " ").trim() ?? null;

  if (isFinished) return { workOrderNumber, processing: false, timerText: null, location, materials: [] };

  const timerLabel = /(?:TIME\s+REMAINING|TIEMPO\s+(?:RESTANTE|DE))/i;
  if (!timerLabel.test(joined)) return null;
  const timerText = parseTimer(joined);
  if (!timerText) return null;

  const materials = parseMaterials(joined, lines);
  if (!materials.length) return null;
  return { workOrderNumber, processing: true, timerText, method: methodMatch?.[0] ?? null, totalCostUec, location, materials, rawOcrText: text };
}

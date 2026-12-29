import type { RefineryQueueObservation, RefineryMaterialLine } from "./refinery";

function cleanLine(value: string) {
  return value.replace(/[|]/g, "I").replace(/\\s+/g, " ").trim();
}
function normalizeMaterial(value: string) {
  return value.normalize("NFKD").replace(/[\\u0300-\\u036f]/g, "").toLocaleLowerCase().replace(/\\s+/g, " ").trim();
}
function parseTimer(text: string) {
  return text.match(/\\b(?:(?:\\d{1,2}h\\s*)?(?:\\d{1,2}m\\s*)?\\d{1,2}s|\\d{1,3}:\\d{2}(?::\\d{2})?)\\b/i)?.[0]?.trim() ?? null;
}
function round2(value: number) { return Math.round(value * 100) / 100; }

function parseSelectedMaterials(lines: string[]): RefineryMaterialLine[] {
  const grouped = new Map<string, RefineryMaterialLine>();
  const start = lines.findIndex(line => /MATERIALES?\\s+SELECCIONADOS|SELECTED\\s+MATERIALS/i.test(line));
  const end = lines.findIndex((line, index) => index > start && /PRECIO\\s+TOTAL|TOTAL\\s+PRICE/i.test(line));
  if (start < 0) return [];
  for (const line of lines.slice(start + 1, end > start ? end : undefined)) {
    const match = line.match(/^(.+?)\\s+(\\d{1,4})\\s+(\\d{1,5})\\s+(\\d{1,5})$/i);
    if (!match) continue;
    const name = match[1].replace(/^(?:(?:CALIDAD|QUALITY|CANTIDAD|QUANT(?:ITY)?|PRODUC(?:IR)?|YIELD|REFINA)\\s+)+/i, "")
      .replace(/\\s*\\[(?:FBR|RMC|BEX|HFP|CRU|ARC|MIC|GEO)\\]$/i, "").trim();
    if (!name || /^(?:MATERIAL\\s+INERTE|INERT\\s+MATERIAL)$/i.test(name)) continue;
    const quality = Number(match[2]), quantityCscu = Number(match[3]), producedCscu = Number(match[4]);
    const quantityScu = round2(quantityCscu / 10), yieldScu = round2(producedCscu / 100), key = normalizeMaterial(name);
    const grade = { quality, quantityCscu, quantityScu, yieldScu, toDo: null, done: null, yieldCscu: producedCscu };
    const existing = grouped.get(key);
    if (existing) {
      existing.qualityBreakdown = [...(existing.qualityBreakdown ?? [{
        quality: existing.quality, quantityCscu: existing.quantityCscu, quantityScu: existing.quantityScu,
        yieldScu: existing.yieldScu, toDo: existing.toDo, done: existing.done, yieldCscu: existing.yieldCscu
      }]), grade];
      existing.quality = null;
      existing.quantityCscu = (existing.quantityCscu ?? 0) + quantityCscu;
      existing.quantityScu = round2((existing.quantityScu ?? 0) + quantityScu);
      existing.yieldScu = round2((existing.yieldScu ?? 0) + yieldScu);
      existing.yieldCscu = (existing.yieldCscu ?? 0) + producedCscu;
    } else grouped.set(key, { material: name, quality, quantityCscu, quantityScu, yieldScu, toDo: null, done: null, yieldCscu: producedCscu });
  }
  return [...grouped.values()];
}

function parseProcessingMaterials(lines: string[]): RefineryMaterialLine[] {
  const header = lines.findIndex(line => /MATERIALES?\\s+PRODUCIDOS|PRODUCED\\s+MATERIALS/i.test(line));
  if (header < 0) return [];
  const end = lines.findIndex((line, index) => index > header && /CAPACIDAD\\s+DE\\s+REFINER[IÍ]A|REFINERY\\s+CAPACITY|TIEMPO\\s+RESTANTE|TIME\\s+REMAINING/i.test(line));
  const rows = lines.slice(header + 1, end > header ? end : undefined);
  const grouped = new Map<string, RefineryMaterialLine>();
  for (const raw of rows) {
    if (/^(?:MATERIAL|MATERIALES|CALIDAD|QUALITY|PRODUCIR|HACER|HECHO|QUANT|CANTIDAD)\\b/i.test(raw)) continue;
    const numeric = [...raw.matchAll(/\\b(\\d{1,4}|[oO][0-9]{2}|sao)\\b/g)];
    if (numeric.length < 2) continue;
    const first = numeric[0];
    const nameRaw = raw.slice(0, first.index).replace(/\\[[^\\]]*\\]/g, " ").replace(/\\bC?(?:FBR|RMC|BEX|HFP|CRU|ARC|MIC|GEO)\\]?/gi, " ").replace(/[()[\\]{}]/g, " ").replace(/\\s+/g, " ").trim();
    if (!nameRaw || /^(?:MATERIAL|MATERIALES|SELECCIONADOS|PRODUCIDOS)$/i.test(nameRaw) || /INERTE|INERT/i.test(nameRaw)) continue;
    const qualityToken = first[1].toLowerCase();
    const quality = qualityToken === "sao" ? 530 : Number(qualityToken.replace(/^o/, "0"));
    if (!Number.isFinite(quality) || quality < 1 || quality > 1000) continue;
    const values = numeric.slice(1).map(item => Number(item[1].toLowerCase() === "sao" ? "530" : item[1].replace(/^o/i, "0")));
    if (!values.length) continue;
    // The first processing-table value is the produced amount. Remaining
    // values correspond to the in-game HACER/HECHO columns when OCR sees them.
    const producedCscu = values[0];
    const toDoCscu = values.length >= 2 ? values[1] : null;
    const doneCscu = values.length >= 3 ? values[2] : null;
    const material = nameRaw.replace(/\\s+/g, " ").trim();
    const key = normalizeMaterial(material);
    const row: RefineryMaterialLine = {
      material, quality, quantityCscu: null, quantityScu: null,
      yieldCscu: producedCscu, yieldScu: round2(producedCscu / 100),
      toDoCscu, toDo: toDoCscu === null ? null : round2(toDoCscu / 100),
      doneCscu, done: doneCscu === null ? null : round2(doneCscu / 100)
    };
    const existing = grouped.get(key);
    if (!existing) grouped.set(key, row);
    else {
      const breakdown = existing.qualityBreakdown ?? [{
        quality: existing.quality, quantityCscu: null, quantityScu: null,
        yieldScu: existing.yieldScu, toDo: existing.toDo, done: existing.done,
        yieldCscu: existing.yieldCscu, toDoCscu: existing.toDoCscu, doneCscu: existing.doneCscu
      }];
      breakdown.push({
        quality, quantityCscu: null, quantityScu: null, yieldScu: row.yieldScu,
        toDo: row.toDo, done: row.done, yieldCscu: row.yieldCscu,
        toDoCscu: row.toDoCscu, doneCscu: row.doneCscu
      });
      existing.qualityBreakdown = breakdown;
      existing.quality = null;
      existing.yieldCscu = (existing.yieldCscu ?? 0) + producedCscu;
      existing.yieldScu = round2((existing.yieldScu ?? 0) + row.yieldScu!);
      existing.toDoCscu = existing.toDoCscu === null || toDoCscu === null ? null : existing.toDoCscu + toDoCscu;
      existing.doneCscu = existing.doneCscu === null || doneCscu === null ? null : existing.doneCscu + doneCscu;
      existing.toDo = existing.toDoCscu === null ? null : round2(existing.toDoCscu / 100);
      existing.done = existing.doneCscu === null ? null : round2(existing.doneCscu / 100);
    }
  }
  return [...grouped.values()];
}

function extractLocation(lines: string[]) {
  const line = lines.find(item => /\\b(?:HUR|ARC|CRU|MIC|PYR)[ -]?L?\\d?\\s+(?:ESTACI[ÓO]N|STATION)\\b/i.test(item));
  if (!line) return null;
  const match = line.match(/((?:HUR|ARC|CRU|MIC|PYR)[ -]?L?\\d?\\s+(?:ESTACI[ÓO]N|STATION)\\s+[A-ZÁÉÍÓÚÜÑ][A-ZÁÉÍÓÚÜÑ /-]{2,35}?)(?=\\s*(?:CENTRO\\s+DE\\s+REFINAMIENTO|M[ÓO]DULO\\b|MODULE\\b|\\/)|$)/i);
  return match?.[1]?.replace(/\\s+/g, " ").trim() ?? null;
}
function extractSelectedShip(lines: string[]) {
  const start = lines.findIndex(line => /SELECCI[ÓO]N\\s+DE\\s+MATERIALES|MATERIAL\\s+SELECTION/i.test(line));
  if (start < 0) return null;
  const end = lines.findIndex((line, index) => index > start && /SELECCI[ÓO]N\\s+DE\\s+PROCESAMIENTO|PROCESSING\\s+SELECTION|MATERIALES?\\s+SELECCIONADOS/i.test(line));
  const section = lines.slice(start, end > start ? end : Math.min(lines.length, start + 5));
  const shipLine = section.find(line => /\\b(?:MISC\\s+)?PROSPECTOR\\b/i.test(line));
  return shipLine?.match(/\\b(?:MISC\\s+)?PROSPECTOR\\b/i)?.[0]?.replace(/\\s+/g, " ") ?? null;
}
function extractWorkOrderNumber(lines: string[]) {
  for (const line of lines) {
    const match = line.match(/^ORDEN\\s+DE\\s*[:#-]?\\s*(\\d{1,3})$/i);
    if (match) return match[1];
  }
  return null;
}
function makeFallbackOrderId(location: string | null, materials: RefineryMaterialLine[]) {
  const source = `${normalizeMaterial(location ?? "unknown")}|${materials.map(row => `${normalizeMaterial(row.material)}:${row.qualityBreakdown?.map(item => item.quality).join(",") ?? row.quality ?? "?"}`).sort().join("|")}`;
  let hash = 2166136261;
  for (let index = 0; index < source.length; index++) hash = Math.imul(hash ^ source.charCodeAt(index), 16777619);
  return `OCR-${(hash >>> 0).toString(16).toUpperCase()}`;
}


export interface RefinerySetupSnapshot {
  method: string | null;
  selectedShip: string | null;
  location: string | null;
  totalCostUec: number | null;
  materials: RefineryMaterialLine[];
  capturedAt: string;
}

/** Captures configuration-only data without creating a live Work Order. */
export function parseRefinerySetupSnapshot(text: string): RefinerySetupSnapshot | null {
  const lines = text.split(/\\r?\\n/).map(cleanLine).filter(Boolean);
  if (/^(?:\\/\\/\\s*)?(?:PROCESANDO|PROCESSING)\\b/im.test(text)) return null;
  const materials = parseSelectedMaterials(lines);
  const method = lines.find(line => /Intercambio\\s+de\\s+Ferron|Ferron\\s+Exchange/i.test(line))
    ?.match(/Intercambio\\s+de\\s+Ferron|Ferron\\s+Exchange/i)?.[0] ?? null;
  const selectedShip = extractSelectedShip(lines);
  if (!materials.length || (!method && !selectedShip)) return null;
  const costLine = lines.find(line => /PRECIO\\s+TOTAL|TOTAL\\s+PRICE/i.test(line));
  const costMatch = costLine?.match(/(?:PRECIO\\s+TOTAL|TOTAL\\s+PRICE)\\s*:?\\s*([\\d.,]+)/i);
  const totalCostUec = costMatch ? Number(costMatch[1].replace(/\\.(?=\\d{3}(?:\\D|$))/g, "").replace(",", ".")) : null;
  return { method, selectedShip, location: extractLocation(lines), totalCostUec: Number.isFinite(totalCostUec) ? totalCostUec : null, materials, capturedAt: new Date().toISOString() };
}

/** Parses both the selection panel and the live processing panel. A queue is
 * emitted only for an explicit PROCESSING state with a valid countdown and
 * recognizable material rows. */
export function parseRefineryOcrText(text: string): RefineryQueueObservation | null {
  const lines = text.split(/\\r?\\n/).map(cleanLine).filter(Boolean);
  const processingIndex = lines.findIndex(line => /^(?:\\/\\/\\s*)?(?:PROCESANDO|PROCESSING)\\b/i.test(line));
  if (processingIndex < 0) return null;
  const timerIndex = lines.findIndex((line, index) => index >= processingIndex && /TIEMPO\\s+(?:DE|RESTANTE)|TIME\\s+REMAINING/i.test(line));
  if (timerIndex < 0) return null;
  const timerText = parseTimer(lines.slice(timerIndex, timerIndex + 3).join(" "));
  if (!timerText) return null;
  const materials = parseProcessingMaterials(lines);
  const selectedMaterials = materials.length ? materials : parseSelectedMaterials(lines);
  if (!selectedMaterials.length) return null;
  const location = extractLocation(lines);
  const explicitOrder = extractWorkOrderNumber(lines);
  const workOrderNumber = explicitOrder ?? makeFallbackOrderId(location, selectedMaterials);
  const methodLine = lines.find(line => /Intercambio\\s+de\\s+Ferron|Ferron\\s+Exchange/i.test(line));
  const costLine = lines.find(line => /PRECIO\\s+TOTAL|TOTAL\\s+PRICE/i.test(line));
  const costMatch = costLine?.match(/(?:PRECIO\\s+TOTAL|TOTAL\\s+PRICE)\\s*:?\\s*([\\d.,]+)/i);
  const totalCostUec = costMatch ? Number(costMatch[1].replace(/\\.(?=\\d{3}(?:\\D|$))/g, "").replace(",", ".")) : null;
  return {
    workOrderNumber, processing: true, timerText,
    method: methodLine?.match(/Intercambio\\s+de\\s+Ferron|Ferron\\s+Exchange/i)?.[0] ?? null,
    location, selectedShip: extractSelectedShip(lines),
    materials: selectedMaterials,
    totalCostUec: Number.isFinite(totalCostUec) ? totalCostUec : null,
    rawOcrText: text
  };
}

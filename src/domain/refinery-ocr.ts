import type { RefineryQueueObservation, RefineryMaterialLine } from "./refinery";

function cleanLine(value: string) {
  return value.replace(/[|]/g, "I").replace(/\s+/g, " ").trim();
}
function normalizeMaterial(value: string) {
  return value.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLocaleLowerCase().replace(/\s+/g, " ").trim();
}
function parseTimer(text: string) {
  return text.match(/\b(?:(?:\d{1,2}h\s*)?(?:\d{1,2}m\s*)?\d{1,2}s|\d{1,3}:\d{2}(?::\d{2})?)\b/i)?.[0]?.trim() ?? null;
}
function round2(value: number) { return Math.round(value * 100) / 100; }

function canonicalMaterial(value: string) {
  const name = value.replace(/\[[^\]]*\]/g, " ").replace(/\bC?(?:FBR|RMC|BEX|HFP|CRU|ARC|MIC|GEO)\]?/gi, " ").replace(/[\[\]{}]/g, " ").replace(/\s+/g, " ").trim();
  const normalized = normalizeMaterial(name);
  const known: Array<[RegExp, string]> = [[/^(?:u?minio|aluminio|aluminum)$/, "ALUMINIO"], [/^corundum(?: i)?$/, "CORUNDUM"], [/^oro(?: m)?$/, "ORO"], [/^cobre(?: m)?$/, "COBRE"], [/^laranite$/, "LARANITE"], [/^taranite$/, "TARANITE"], [/^tungsteno$/, "TUNGSTENO"]];
  return known.find(([pattern]) => pattern.test(normalized))?.[1] ?? name.toLocaleUpperCase();
}
function parseSelectedMaterials(lines: string[]): RefineryMaterialLine[] {
  const grouped = new Map<string, RefineryMaterialLine>();
  const start = lines.findIndex(line => /MATERIALES?\s+SELECCIONADOS|SELECTED\s+MATERIALS/i.test(line));
  const end = lines.findIndex((line,index) => index > start && /PRECIO\s+TOTAL|TOTAL\s+PRICE/i.test(line));
  if (start < 0) return [];
  for (const line of lines.slice(start + 1, end > start ? end : undefined)) {
    const match = line.match(/^(.+?)\s+(\d{1,4}|[oO]\d{2})\s+(\d{1,5})(?:\s+(\d{1,5}|--|—))?\s*$/i);
    if (!match) continue;
    const material = canonicalMaterial(match[1]);
    if (!material || /^(?:MATERIAL INERTE|INERT MATERIAL)$/i.test(material)) continue;
    const quality = Number(match[2].replace(/^o/i,"0")), quantityCscu = Number(match[3]);
    const producedCscu = match[4] && !/^[-—]+$/.test(match[4]) ? Number(match[4]) : null;
    const key = normalizeMaterial(material);
    const grade = { quality, quantityCscu, quantityScu: round2(quantityCscu/10), yieldScu: producedCscu == null ? null : round2(producedCscu/100), toDo:null, done:null, yieldCscu:producedCscu };
    const existing = grouped.get(key);
    if (!existing) grouped.set(key,{material,quality,quantityCscu,quantityScu:grade.quantityScu,yieldScu:grade.yieldScu,yieldCscu:producedCscu,toDo:null,done:null});
    else {
      const grades = existing.qualityBreakdown ?? [{quality:existing.quality,quantityCscu:existing.quantityCscu,quantityScu:existing.quantityScu,yieldScu:existing.yieldScu,toDo:null,done:null,yieldCscu:existing.yieldCscu}];
      const prior=grades.find(item=>item.quality===quality);
      if(prior){prior.quantityCscu=quantityCscu;prior.quantityScu=grade.quantityScu;if(producedCscu!=null){prior.yieldCscu=producedCscu;prior.yieldScu=grade.yieldScu;}} else grades.push(grade);
      existing.qualityBreakdown=grades; existing.quality=null;
      existing.quantityCscu=grades.reduce((sum,item)=>sum+(item.quantityCscu??0),0); existing.quantityScu=round2(existing.quantityCscu/10);
      existing.yieldCscu=grades.every(item=>item.yieldCscu==null)?null:grades.reduce((sum,item)=>sum+(item.yieldCscu??0),0);
      existing.yieldScu=existing.yieldCscu==null?null:round2(existing.yieldCscu/100);
    }
  }
  return [...grouped.values()];
}

function parseProcessingMaterials(lines: string[]): RefineryMaterialLine[] {
  const header = lines.findIndex(line => /MATERIALES?\\s+PRODUCIDOS|PRODUCED\\s+MATERIALS/i.test(line));
  if (header < 0) return [];

  const end = lines.findIndex((line, index) => index > header &&
    /CAPACIDAD\\s+DE\\s+REFINER[IÍ]A|REFINERY\\s+CAPACITY|TIEMPO\\s+RESTANTE|TIME\\s+REMAINING|SELECCI[ÓO]N\\s+DE\\s+MATERIALES/i.test(line));
  const grouped = new Map<string, RefineryMaterialLine>();
  // OCR can concatenate text from the left-hand specialization panel with a
  // result row from the central panel. Anchor the row at a recognized
  // commodity label before reading its numeric columns; never parse the
  // specialization prefix as part of the material or its quality.
  const materialNames = [
    "CORUNDUM", "QUANTANIUM", "LARANITE", "TARANITE", "TUNGSTENO",
    "TUNGSTEN", "ALUMINIO", "ALUMINUM", "COBRE", "COPPER", "ORO", "GOLD",
    "HEPHAESTANITE", "BEXALITE", "AGRICIUM", "BORASE", "GALLITE",
    "HADANITE", "KOPION", "BERYL", "INERT MATERIAL", "MATERIAL INERTE"
  ];
  for (const raw of lines.slice(header + 1, end > header ? end : undefined)) {
    if (/ESPECIALIZACIONES?\\s+DE\\s+MATERIALES|MATERIAL\\s+SPECIALIZATIONS?/i.test(raw)) continue;
    const upper = raw.toLocaleUpperCase();
    const anchors = materialNames
      .map(name => ({ name, index: upper.lastIndexOf(name) }))
      .filter(item => item.index >= 0)
      .sort((a, b) => b.index - a.index);
    if (!anchors.length) continue;
    const anchor = anchors[0];
    const materialStart = anchor.index;
    const materialAndColumns = raw.slice(materialStart);
    // A specialization entry has its bonus after the material name. If the
    // bonus is before the anchored commodity, it belongs to another panel's
    // text merged into this OCR row and is deliberately ignored.
    if (/[+-]\\s*\\d+(?:[.,]\\d+)?\\s*%|[+-]\\s*\\d+\\s*\\/\\s*\\d+/i.test(materialAndColumns)) continue;
    const numeric = [...materialAndColumns.matchAll(/\\b(\\d{1,4}|[oO][0-9]{2}|sao)\\b/g)];
    if (numeric.length < 2) continue;
    const material = canonicalMaterial(materialAndColumns.slice(0, numeric[0].index));
    if (!material || /INERTE|INERT/i.test(material)) continue;

    const token = numeric[0][1].toLowerCase();
    const quality = token === "sao" ? 530 : Number(token.replace(/^o/, "0"));
    if (!Number.isFinite(quality) || quality < 1 || quality > 1000) continue;
    const producedToken = numeric[1][1].toLowerCase();
    const producedCscu = Number(producedToken === "sao" ? "530" : producedToken.replace(/^o/i, "0"));
    if (!Number.isFinite(producedCscu)) continue;

    const key = normalizeMaterial(material);
    const grade = { quality, quantityCscu: null, quantityScu: null, yieldScu: round2(producedCscu / 100), toDo: null, done: null, yieldCscu: producedCscu };
    const existing = grouped.get(key);
    if (!existing) {
      grouped.set(key, { material, quality, quantityCscu: null, quantityScu: null, yieldScu: grade.yieldScu, yieldCscu: producedCscu, toDo: null, done: null });
    } else {
      const grades = existing.qualityBreakdown ?? [{
        quality: existing.quality, quantityCscu: existing.quantityCscu, quantityScu: existing.quantityScu,
        yieldScu: existing.yieldScu, toDo: null, done: null, yieldCscu: existing.yieldCscu
      }];
      const prior = grades.find(item => item.quality === quality);
      if (prior) { prior.yieldCscu = producedCscu; prior.yieldScu = grade.yieldScu; }
      else grades.push(grade);
      existing.qualityBreakdown = grades;
      existing.quality = null;
      existing.yieldCscu = grades.reduce((sum, item) => sum + (item.yieldCscu ?? 0), 0);
      existing.yieldScu = round2(existing.yieldCscu / 100);
    }
  }
  return [...grouped.values()];
}

function extractLocation(lines: string[]) {
  const line = lines.find(item => /\b(?:HUR|ARC|CRU|MIC|PYR)[ -]?L?\d?\s+(?:ESTACI[ÓO]N|STATION)\b/i.test(item));
  if (!line) return null;
  const match = line.match(/((?:HUR|ARC|CRU|MIC|PYR)[ -]?L?\d?\s+(?:ESTACI[ÓO]N|STATION)\s+[A-ZÁÉÍÓÚÜÑ][A-ZÁÉÍÓÚÜÑ /-]{2,35}?)(?=\s*(?:CENTRO\s+DE\s+REFINAMIENTO|M[ÓO]DULO\b|MODULE\b|\/)|$)/i);
  return match?.[1]?.replace(/\s+/g, " ").trim() ?? null;
}
function extractSelectedShip(lines: string[]) {
  const start = lines.findIndex(line => /SELECCI[ÓO]N\s+DE\s+MATERIALES|MATERIAL\s+SELECTION/i.test(line));
  if (start < 0) return null;
  const end = lines.findIndex((line, index) => index > start && /SELECCI[ÓO]N\s+DE\s+PROCESAMIENTO|PROCESSING\s+SELECTION|MATERIALES?\s+SELECCIONADOS/i.test(line));
  const section = lines.slice(start, end > start ? end : Math.min(lines.length, start + 5));
  const shipLine = section.find(line => /\b(?:MISC\s+)?PROSPECTOR\b/i.test(line));
  return shipLine?.match(/\b(?:MISC\s+)?PROSPECTOR\b/i)?.[0]?.replace(/\s+/g, " ") ?? null;
}
function extractWorkOrderNumber(lines: string[]) {
  for (const line of lines) {
    const match = line.match(/^ORDEN\s+DE\s*[:#-]?\s*(\d{1,3})$/i);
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
  const lines = text.split(/\r?\n/).map(cleanLine).filter(Boolean);
  if (/^(?:\/\/\s*)?(?:PROCESANDO|PROCESSING)\b/im.test(text)) return null;
  const materials = parseSelectedMaterials(lines);
  const method = lines.find(line => /Intercambio\s+de\s+Ferron|Ferron\s+Exchange/i.test(line))
    ?.match(/Intercambio\s+de\s+Ferron|Ferron\s+Exchange/i)?.[0] ?? null;
  const selectedShip = extractSelectedShip(lines);
  if (!materials.length || (!method && !selectedShip)) return null;
  const costLine = lines.find(line => /PRECIO\s+TOTAL|TOTAL\s+PRICE/i.test(line));
  const costMatch = costLine?.match(/(?:PRECIO\s+TOTAL|TOTAL\s+PRICE)\s*:?\s*([\d.,]+)/i);
  const totalCostUec = costMatch ? Number(costMatch[1].replace(/\.(?=\d{3}(?:\D|$))/g, "").replace(",", ".")) : null;
  return { method, selectedShip, location: extractLocation(lines), totalCostUec: Number.isFinite(totalCostUec) ? totalCostUec : null, materials, capturedAt: new Date().toISOString() };
}

/** Parses both the selection panel and the live processing panel. A queue is
 * emitted only for an explicit PROCESSING state with a valid countdown and
 * recognizable material rows. */
export function parseRefineryOcrText(text: string): RefineryQueueObservation | null {
  const lines = text.split(/\r?\n/).map(cleanLine).filter(Boolean);
  const processingIndex = lines.findIndex(line => /\b(?:PROCESANDO|PROCESSING)\b/i.test(line));
  if (processingIndex < 0) return null;
  const timerIndex = lines.findIndex((line, index) => index >= processingIndex && /TIEMPO\s+(?:DE|RESTANTE)|TIME\s+REMAINING/i.test(line));
  if (timerIndex < 0) return null;
  const timerText = parseTimer(lines.slice(timerIndex, timerIndex + 3).join(" "));
  if (!timerText) return null;
  const materials = parseProcessingMaterials(lines);
  const selectedMaterials = materials.length ? materials : parseSelectedMaterials(lines);
  if (!selectedMaterials.length) return null;
  const location = extractLocation(lines);
  const explicitOrder = extractWorkOrderNumber(lines);
  const workOrderNumber = explicitOrder ?? makeFallbackOrderId(location, selectedMaterials);
  const methodLine = lines.find(line => /Intercambio\s+de\s+Ferron|Ferron\s+Exchange/i.test(line));
  const costLine = lines.find(line => /PRECIO\s+TOTAL|TOTAL\s+PRICE/i.test(line));
  const costMatch = costLine?.match(/(?:PRECIO\s+TOTAL|TOTAL\s+PRICE)\s*:?\s*([\d.,]+)/i);
  const totalCostUec = costMatch ? Number(costMatch[1].replace(/\.(?=\d{3}(?:\D|$))/g, "").replace(",", ".")) : null;
  return {
    workOrderNumber, processing: true, timerText,
    method: methodLine?.match(/Intercambio\s+de\s+Ferron|Ferron\s+Exchange/i)?.[0] ?? null,
    location, selectedShip: extractSelectedShip(lines),
    materials: selectedMaterials,
    totalCostUec: Number.isFinite(totalCostUec) ? totalCostUec : null,
  };
}

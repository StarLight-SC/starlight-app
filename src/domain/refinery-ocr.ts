import type { RefineryQueueObservation, RefineryMaterialLine } from "./refinery";

function cleanLine(value: string) {
  return value.replace(/[|]/g, "I").replace(/\s+/g, " ").trim();
}
function normalizeMaterial(value: string) {
  return value.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLocaleLowerCase().replace(/\s+/g, " ").trim();
}
function parseTimer(text: string) {
  const value = text.match(/\b(?:(?:\d{1,2}h\s*)?(?:\d{1,2}m(?:\s*\d{1,2}s)?|\d{1,2}s)|\d{1,3}:\d{2}(?::\d{2})?)\b/i)?.[0]?.trim();
  if (!value) return null;

  const clock = /^(?:(\d{1,3}):)?([0-5]?\d):([0-5]\d)$/.exec(value);
  if (clock) {
    const total = Number(clock[1] ?? 0) * 3600 + Number(clock[2]) * 60 + Number(clock[3]);
    return total > 0 ? value : null;
  }

  const labeled = /^(?:(\d{1,2})h\s*)?(?:(\d{1,2})m(?:\s*(\d{1,2})s)?|(\d{1,2})s)$/i.exec(value);
  if (!labeled) return null;
  const total = Number(labeled[1] ?? 0) * 3600
    + Number(labeled[2] ?? 0) * 60
    + Number(labeled[3] ?? labeled[4] ?? 0);
  return total > 0 ? value : null;
}
function round2(value: number) { return Math.round(value * 100) / 100; }

function canonicalMaterial(value: string) {
  const name = value.replace(/\[[^\]]*\]/g, " ").replace(/\bC?(?:FBR|RMC|BEX|HFP|CRU|ARC|MIC|GEO)\]?/gi, " ").replace(/[\[\]{}]/g, " ").replace(/\s+/g, " ").trim();
  const normalized = normalizeMaterial(name);
  const known: Array<[RegExp, string]> = [[/^(?:u?minio|aluminio|aluminum)$/, "ALUMINIO"], [/^(?:corundum(?: i)?|und(?:um|ijm|im))$/, "CORUNDUM"], [/^oro(?: m)?$/, "ORO"], [/^cobre(?: m)?$/, "COBRE"], [/^laranite$/, "LARANITE"], [/^taranite$/, "TARANITE"], [/^tungsteno$|^tungsten$/, "TUNGSTENO"], [/^hephaestanite$|^heph(?:aestanite)?$/, "HEPHAESTANITE"], [/^quantanium$|^quant(?:\.)?$/, "QUANTANIUM"], [/^bexalite$/, "BEXALITE"], [/^agricium$/, "AGRICIUM"], [/^borase$/, "BORASE"], [/^gallite$/, "GALLITE"], [/^hadanite$/, "HADANITE"], [/^beryl$/, "BERYL"]];
  return known.find(([pattern]) => pattern.test(normalized))?.[1] ?? name.toLocaleUpperCase();
}
function parseSelectedMaterials(lines: string[]): RefineryMaterialLine[] {
  const grouped = new Map<string, RefineryMaterialLine>();
  const start = lines.findIndex(line => /MATERIALES?\s+SELECCIONADOS?|SELECTED\s+MATERIALS|MATERIALS?\s+SELECTED/i.test(line));
  const end = lines.findIndex((line,index) => index > start && /P(?:RE|RR)CIO\s+TOTAL|TOTAL\s+PRICE/i.test(line));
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
  const header = lines.findIndex(line => /MATERIALES?\s+PRODUCIDOS|PRODUCED\s+MATERIALS|MATERIALS?\s+PRODUCED/i.test(line));
  if (header < 0) return [];

  const end = lines.findIndex((line, index) => index > header &&
    /CAPACIDAD\s+DE\s+REFINER[IÍ]A|REFINERY\s+CAPACITY|TIEMPO\s+RESTANTE|TIME\s+REMAINING|SELECCI[ÓO]N\s+DE\s+MATERIALES|MATERIAL\s+SELECTION/i.test(line));
  const headerText = lines[header].toLocaleUpperCase();
  const hasInputQuantity = /\bCANTIDAD\b|\bQUANTITY\b/i.test(headerText);
  const grouped = new Map<string, RefineryMaterialLine>();
  // OCR can concatenate text from the left-hand specialization panel with a
  // result row from the central panel. Anchor the row at a recognized
  // commodity label before reading its numeric columns; never parse the
  // specialization prefix as part of the material or its quality.
  const materialNames = [
    "CORUNDUM", "QUANTANIUM", "LARANITE", "TARANITE", "TUNGSTENO",
    "TUNGSTEN", "ALUMINIO", "ALUMINUM", "COBRE", "COPPER", "ORO", "GOLD",
    "HEPHAESTANITE", "BEXALITE", "AGRICIUM", "BORASE", "GALLITE", "SAVRILIUM",
    "HADANITE", "KOPION", "BERYL", "INERT MATERIAL", "MATERIAL INERTE"
  ];
  for (const raw of lines.slice(header + 1, end > header ? end : undefined)) {
    if (/ESPECIALIZACIONES?\s+DE\s+MATERIALES|MATERIAL\s+SPECIALIZATIONS?/i.test(raw)) continue;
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
    if (/[+-]\s*\d+(?:[.,]\d+)?\s*(?:%|\b)|[+-]\s*\d+\s*\/\s*\d+/i.test(materialAndColumns)) continue;
    const numeric = [...materialAndColumns.matchAll(/\b(\d{1,4}|[oO][0-9]{2}|sao)\b/g)];
    if (numeric.length < 2) continue;
    const material = canonicalMaterial(materialAndColumns.slice(0, numeric[0].index));
    if (!material || /INERTE|INERT/i.test(material)) continue;

    const readNumber = (token: string) => token.toLowerCase() === "sao" ? 530 : Number(token.replace(/^o/i, "0"));
    const quality = readNumber(numeric[0][1]);
    if (!Number.isFinite(quality) || quality < 1 || quality > 1000) continue;
    // Selection-style tables expose QUALITY / QUANTITY / PRODUCE. The live
    // processing table instead exposes QUALITY / PRODUCE / TO DO / DONE.
    const quantityCscu = hasInputQuantity && numeric.length >= 3 ? readNumber(numeric[1][1]) : null;
    const producedCscu = readNumber(numeric[hasInputQuantity && numeric.length >= 3 ? 2 : 1][1]);
    if (!Number.isFinite(producedCscu)) continue;

    const key = normalizeMaterial(material);
    const grade = { quality, quantityCscu, quantityScu: quantityCscu == null ? null : round2(quantityCscu / 10), yieldScu: round2(producedCscu / 100), toDo: null, done: null, yieldCscu: producedCscu };
    const existing = grouped.get(key);
    if (!existing) {
      grouped.set(key, { material, quality, quantityCscu, quantityScu: grade.quantityScu, yieldScu: grade.yieldScu, yieldCscu: producedCscu, toDo: null, done: null });
    } else {
      const grades = existing.qualityBreakdown ?? [{
        quality: existing.quality, quantityCscu: existing.quantityCscu, quantityScu: existing.quantityScu,
        yieldScu: existing.yieldScu, toDo: null, done: null, yieldCscu: existing.yieldCscu
      }];
      const prior = grades.find(item => item.quality === quality);
      if (prior) {
        prior.quantityCscu = quantityCscu ?? prior.quantityCscu;
        prior.quantityScu = quantityCscu == null ? prior.quantityScu : grade.quantityScu;
        prior.yieldCscu = producedCscu;
        prior.yieldScu = grade.yieldScu;
      } else grades.push(grade);
      existing.qualityBreakdown = grades;
      existing.quality = null;
      existing.quantityCscu = grades.every(item => item.quantityCscu == null) ? null : grades.reduce((sum, item) => sum + (item.quantityCscu ?? 0), 0);
      existing.quantityScu = existing.quantityCscu == null ? null : round2(existing.quantityCscu / 10);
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
  const start = lines.findIndex(line => /SELECCI[ÓO]N\s+DE\s+MATERIALES|MATERIAL\s+SELECTION|SELECTION\s+OF\s+MATERIALS/i.test(line));
  if (start < 0) return null;
  const end = lines.findIndex((line, index) => index > start && /SELECCI[ÓO]N\s+DE\s+PROCESAMIENTO|PROCESSING\s+SELECTION|MATERIALES?\s+SELECCIONADOS|SELECTED\s+MATERIALS/i.test(line));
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


function extractRefineryTotalPrice(lines: string[]): number | null {
  // OCR can split both the label ("PRRCIO" / "TOTAL") and the amount/unit
  // into separate rows. Search the complete reading order.
  const joined = lines.join(" ").replace(/\s+/g, " ");
  const label = /P(?:RE|RR)CIO\s+TOTAL|TOTAL\s+PRICE/i.exec(joined);
  if (!label) return null;
  const amountText = joined.slice(label.index + label[0].length)
    .match(/(?:^|\s)(\d{1,3}(?:[.,]\d{3})*(?:[.,]\d{2})|\d+(?:[.,]\d{1,2})?)(?=\s|$)/)?.[1];
  if (!amountText) return null;
  const normalized = amountText.includes(",") && amountText.includes(".")
    ? amountText.replace(/\./g, "").replace(",", ".")
    : amountText.replace(",", ".");
  const amount = Number(normalized);
  return Number.isFinite(amount) ? amount : null;
}

export interface RefinerySetupSnapshot {
  operationId?: string;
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
  if (/TIEMPO\s+RESTANTE|TIME\s+REMAINING|REMAINING\s+TIME|MATERIALES?\s+PRODUCIDOS|PRODUCED\s+MATERIALS|\bWORK\s+ORDER\b/i.test(text)) return null;
  const quoteTimer = extractTimerForLabel(lines, /TIEMPO\s+DE|ESTIMATED\s+TIME|TIME\s+ESTIMATE/i);
  if (!quoteTimer) return null;
  const materials = parseFragmentedSetupMaterials(text);
  const method = lines.find(line => /Intercambio\s+de\s+Ferron|Ferron\s+Exchange/i.test(line))
    ?.match(/Intercambio\s+de\s+Ferron|Ferron\s+Exchange/i)?.[0] ?? null;
  const selectedShip = extractSelectedShip(lines);
  if (!materials.length) return null;
  const totalCostUec = extractRefineryTotalPrice(lines);
  if (totalCostUec == null || !Number.isFinite(totalCostUec)) return null;
  return { method, selectedShip, location: extractLocation(lines), totalCostUec, materials, capturedAt: new Date().toISOString() };
}

/** Parses both the selection panel and the live processing panel. A queue is
 * emitted only for an explicit PROCESSING state with a valid countdown and
 * recognizable material rows. */
export function parseRefineryOcrText(text: string): RefineryQueueObservation | null {
  const lines = text.split(/\r?\n/).map(cleanLine).filter(Boolean);
  const processingIndex = lines.findIndex(line => /\b(?:PROCESANDO|PROCESSING)\b/i.test(line));
  if (processingIndex < 0) return null;
  const timerText = extractTimerForLabel(lines, /TIEMPO\s+RESTANTE|TIME\s+REMAINING|REMAINING\s+TIME/i);
  if (!timerText) return null;
  if (!lines.some(line => /MATERIALES?\s+PRODUCIDOS|PRODUCED\s+MATERIALS/i.test(line))) return null;
  const selectedMaterials = parseProcessingMaterials(lines);
  if (!selectedMaterials.length) return null;
  const location = extractLocation(lines);
  const explicitOrder = extractWorkOrderNumber(lines);
  const workOrderNumber = explicitOrder ?? makeFallbackOrderId(location, selectedMaterials);
  const methodLine = lines.find(line => /Intercambio\s+de\s+Ferron|Ferron\s+Exchange/i.test(line));
  const totalCostUec = extractRefineryTotalPrice(lines);
  return {
    workOrderNumber, processing: true, timerText,
    method: methodLine?.match(/Intercambio\s+de\s+Ferron|Ferron\s+Exchange/i)?.[0] ?? null,
    location, selectedShip: extractSelectedShip(lines),
    materials: selectedMaterials,
    totalCostUec: Number.isFinite(totalCostUec) ? totalCostUec : null,
  };
}


function normalizedOcrLines(text: string): string[] {
  return text.split(/\r?\n/)
    .map(line => line.replace(/^\[[^\]]+\]\s*/, "").replace(/^\/\/\s*/, "").trim())
    .filter(Boolean);
}

function extractTimerForLabel(lines: string[], labelPattern: RegExp): string | null {
  // OCR frequently splits labels and countdowns across separate text rows
  // (for example: "TIEMPO" / "DE" / "30m" / "54s"). Search the joined
  // reading order so fragmented labels and timers remain recoverable.
  const joined = lines.join(" ").replace(/\s+/g, " ");
  const label = labelPattern.exec(joined);
  if (!label) return null;
  return parseTimer(joined.slice(label.index + label[0].length));
}

function extractTimerAcrossLines(lines: string[]): string | null {
  return extractTimerForLabel(lines, /TIEMPO\s+RESTANTE|TIME\s+REMAINING|REMAINING\s+TIME/i)
    ?? extractTimerForLabel(lines, /TIEMPO\s+DE|ESTIMATED\s+TIME|TIME\s+ESTIMATE/i);
}

function parseFragmentedSetupMaterials(text: string): RefineryMaterialLine[] {
  const lines = normalizedOcrLines(text);
  const joined = lines.join(" ").replace(/\s+/g, " ");
  const start = joined.search(/MATERIALES?\s+SELECCIONADOS?(?=\s|CALIDAD|ALIDAD|QUALITY|QUANTITY|CANTIDA|QUANT)|SELECTED\s+MATERIALS|MATERIALS?\s+SELECTED/i);
  if (start < 0) return parseSelectedMaterials(lines);
  const body = joined.slice(start).replace(/^MATERIALES?\s+SELECCIONADOS?(?:\s*(?:CALIDAD|ALIDAD|QUALITY|QUANTITY|CANTIDA)|\s+)?/i, "").replace(/^SELECTED\s+MATERIALS|^MATERIALS?\s+SELECTED/i, "");
  const anchors = [
    { re: /(?:CORUNDUM|UND(?:UM|IJM|IM))(?:\s*\([^)]*\))?/gi, name: "CORUNDUM" },
    { re: /(?:ALUMINIO|ALUMINUM|LIMINIO)(?:\s*\([^)]*\))?/gi, name: "ALUMINIO" },
    { re: /TUNGSTENO|TUNGSTEN/gi, name: "TUNGSTENO" },
    { re: /LARANITE/gi, name: "LARANITE" },
    { re: /TARANITE/gi, name: "TARANITE" },
    { re: /HEPHAESTANITE|HEPH(?:\.)?/gi, name: "HEPHAESTANITE" },
    { re: /QUANTANIUM|QUANT(?:\.)?/gi, name: "QUANTANIUM" },
    { re: /BEXALITE/gi, name: "BEXALITE" },
    { re: /AGRICIUM/gi, name: "AGRICIUM" },
    { re: /BORASE/gi, name: "BORASE" },
    { re: /GALLITE/gi, name: "GALLITE" },
    { re: /HADANITE/gi, name: "HADANITE" },
    { re: /SAVRILIUM/gi, name: "SAVRILIUM" },
    { re: /KOPION/gi, name: "KOPION" },
    { re: /BERYL/gi, name: "BERYL" },
    { re: /COBRE|COPPER/gi, name: "COBRE" },
    { re: /ORO|GOLD/gi, name: "ORO" },
    { re: /MATERIAL\s+INERTE|INERT\s+MATERIAL/gi, name: "MATERIAL INERTE" }
  ];
  const found: Array<{ index: number; end: number; name: string }> = [];
  for (const anchor of anchors) {
    for (const match of body.matchAll(anchor.re)) {
      if (match.index !== undefined) found.push({ index: match.index, end: match.index + match[0].length, name: anchor.name });
    }
  }
  found.sort((a, b) => a.index - b.index);
  const grouped = new Map<string, RefineryMaterialLine>();
  for (let i = 0; i < found.length; i++) {
    const item = found[i];
    const segment = body.slice(item.end, found[i + 1]?.index ?? body.length);
    if (item.name === "MATERIAL INERTE") continue;
    const nums = [...segment.matchAll(/\b(\d{1,4}|[oO]\d{2})\b/g)].map(m => Number(m[1].replace(/^o/i, "0")));
    if (nums.length < 2) continue;
    const [quality, quantity, produced = null] = nums;
    if (quality < 1 || quality > 1000) continue;
    const key = normalizeMaterial(item.name);
    const prior = grouped.get(key);
    const grade = { quality, quantityCscu: quantity, quantityScu: round2(quantity / 10), yieldScu: produced == null ? null : round2(produced / 100), toDo: null, done: null, yieldCscu: produced };
    if (!prior) {
      grouped.set(key, { material: item.name, quality, quantityCscu: quantity, quantityScu: grade.quantityScu, yieldScu: grade.yieldScu, yieldCscu: produced, toDo: null, done: null });
    } else {
      const grades = prior.qualityBreakdown ?? [{ quality: prior.quality, quantityCscu: prior.quantityCscu, quantityScu: prior.quantityScu, yieldScu: prior.yieldScu, toDo: null, done: null, yieldCscu: prior.yieldCscu }];
      grades.push(grade);
      prior.qualityBreakdown = grades;
      prior.quality = null;
      prior.quantityCscu = grades.reduce((sum, row) => sum + (row.quantityCscu ?? 0), 0);
      prior.quantityScu = round2(prior.quantityCscu / 10);
      prior.yieldCscu = grades.every(row => row.yieldCscu == null) ? null : grades.reduce((sum, row) => sum + (row.yieldCscu ?? 0), 0);
      prior.yieldScu = prior.yieldCscu == null ? null : round2(prior.yieldCscu / 100);
    }
  }
  return [...grouped.values()];
}

export interface ConsolidatedRefineryOcrResult {
  observation: RefineryQueueObservation;
  setup: RefinerySetupSnapshot | null;
  confirmedMaterials: RefineryMaterialLine[];
  warnings: string[];
}

/** Reads both screenshots independently, then reconciles them into one Work Order result. */
export function reconcileRefineryOcr(setupText: string, confirmedText: string): ConsolidatedRefineryOcrResult | null {
  const setupLines = normalizedOcrLines(setupText);
  const confirmedLines = normalizedOcrLines(confirmedText);
  const combinedLines = [...setupLines, ...confirmedLines];
  const setupJoined = setupLines.join(" ").replace(/\s+/g, " ");
  const confirmedJoined = confirmedLines.join(" ").replace(/\s+/g, " ");
  const allJoined = combinedLines.join(" ").replace(/\s+/g, " ");
  const setupMaterials = parseFragmentedSetupMaterials(setupText);

  const method = allJoined.match(/Intercambio\s+de\s+Ferron|Ferron\s+Exchange/i)?.[0] ?? null;
  const ship = allJoined.match(/(?:MISC\s+)?PROSPECTOR/i)?.[0] ?? null;
  // Location is read only from the header area before the ship/material
  // selection panel. This prevents later OCR regions from leaking into it.
  const selectionStart = setupLines.findIndex(line => /SELECCI[ÓO]N\s+DE\s+MATERIALES|MATERIAL\s+SELECTION/i.test(line));
  const locationRegion = setupLines.slice(0, selectionStart >= 0 ? selectionStart : setupLines.length).join(" ");
  const locationMatch = locationRegion.match(/\b(?:HUR|ARC|CRU|MIC|PYR)[ -]?L?\d?\s+ESTACI[ÓO]N\s+[A-ZÁÉÍÓÚÜÑ ]{3,45}?(?=\s+CENTRO\s+DE\s+REFINAMIENTO|$)/i);
  const location = locationMatch?.[0]?.replace(/\s+/g, " ").trim() ?? null;

  const cost = extractRefineryTotalPrice(combinedLines);
  const confirmedNames = [...confirmedJoined.matchAll(/CORUNDUM|UNDUM|ALUMINIO|ALUMINUM|LIMINIO|TUNGSTENO|TUNGSTEN|LARANITE|TARANITE|QUANTANIUM|COBRE|COPPER|ORO|GOLD/gi)]
    .map(match => canonicalMaterial(match[0]));
  const uniqueConfirmed = [...new Set(confirmedNames)];
  const materials = setupMaterials.length ? setupMaterials : parseSelectedMaterials(setupLines);
  const reconciled = materials.map(material => {
    const matched = uniqueConfirmed.find(name =>
      normalizeMaterial(name) === normalizeMaterial(material.material) ||
      (name === "CORUNDUM" && /^(?:UNDUM|UNDIJM|CORUNDUM)$/i.test(material.material)) ||
      (name === "ALUMINIO" && /^(?:LIMINIO|ALUMINIO|ALUMINUM)$/i.test(material.material)));
    return matched ? { ...material, material: matched } : material;
  });

  const timer = extractTimerForLabel(confirmedLines, /TIEMPO\s+RESTANTE|TIME\s+REMAINING|REMAINING\s+TIME/i)
    ?? extractTimerForLabel(setupLines, /TIEMPO\s+DE|ESTIMATED\s+TIME|TIME\s+ESTIMATE/i);
  const processing = /PROCESANDO|PROCESSING/i.test(confirmedJoined) || /PROCESANDO|PROCESSING/i.test(setupJoined);
  const warnings: string[] = [];
  if (!setupMaterials.length) warnings.push("No se pudieron reconstruir filas de materiales desde la captura de configuración.");
  if (!uniqueConfirmed.length) warnings.push("La captura de cola no aportó nombres de materiales reconocibles.");
  if (!timer) warnings.push("No se detectó temporizador en ninguna captura.");
  if (!processing) warnings.push("No se detectó estado de procesamiento; se conserva la información disponible sin inventar el estado.");
  if (!reconciled.length) return null;

  const explicit = extractWorkOrderNumber(combinedLines);
  const workOrderNumber = explicit ?? makeFallbackOrderId(location, reconciled);
  return {
    observation: {
      workOrderNumber, processing, timerText: timer ?? "NO DISPONIBLE", method, location, selectedShip: ship,
      materials: reconciled, totalCostUec: cost !== null && Number.isFinite(cost) ? cost : null
    },
    setup: setupMaterials.length ? { method, selectedShip: ship, location, totalCostUec: cost !== null && Number.isFinite(cost) ? cost : null, materials: setupMaterials, capturedAt: new Date().toISOString() } : null,
    confirmedMaterials: uniqueConfirmed.map(material => ({ material, quality: null, quantityCscu: null, quantityScu: null, yieldScu: null, yieldCscu: null, toDo: null, done: null })),
    warnings
  };
}

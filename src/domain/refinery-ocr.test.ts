import { describe, expect, it } from "vitest";
import { parseRefineryOcrText, parseRefinerySetupSnapshot, reconcileRefineryOcr } from "./refinery-ocr";
import { applyRefinerySnapshot } from "./refinery";

describe("refinery OCR parser", () => {
  it("ignores irrelevant panels and extracts the selected ship and refinery fields", () => {
    const capture = [
      "SISTEMA DE REFINERIA C47.02",
      "HUR-L2 ESTACIÓN FAITHFUL DREAM",
      "ESPECIALIZACIONES DE MATERIALES",
      "Corundum (C.) +1%",
      "Corundum (C.) + 196",
      "Quant. + 196",
      "CAPACIDAD DE REFINERIA",
      "MATERIAS PRIMAS EN MANIFIESTO 578",
      "CONFIGURACION",
      "ORDEN DE 1",
      "SELECCIÓN DE MATERIALES",
      "MISC Prospector",
      "SELECCIÓN DE PROCESAMIENTO, RENDIMIENTO Y COSTOS",
      "Intercambio de Ferron",
      "MATERIALES PRODUCIDOS CALIDAD CANTIDAD PRODUC REFINA",
      "LARANITE (C.) [FBR] 510 50 22",
      "TUNGSTENO (M.) [FBR] 363 423 190",
      "TUNGSTENO (M.) [FBR] 530 103 46",
      "MATERIAL INERTE 0 238 0",
      "PRECIO TOTAL 162.00 UEC",
      "PROCESANDO",
      "TIEMPO RESTANTE",
      "17m 20s"
    ].join("\n");
    const result = parseRefineryOcrText(capture);
    expect(result).toMatchObject({
      workOrderNumber: "1", processing: true, timerText: "17m 20s",
      method: "Intercambio de Ferron", totalCostUec: 162,
      location: "HUR-L2 ESTACIÓN FAITHFUL DREAM", selectedShip: "MISC Prospector"
    });
    expect(result?.materials).toHaveLength(2);
    expect(result?.materials[1]).toMatchObject({ material: "TUNGSTENO (M.)", quality: null, quantityCscu: 526, quantityScu: 52.6, yieldScu: 2.36 });
    expect(result?.materials[1].qualityBreakdown?.map(row => row.quality)).toEqual([363, 530]);
    expect(result).not.toHaveProperty("rawOcrText");
  });

  it("keeps specialization bonuses out when OCR merges left and center refinery panels", () => {
    const capture = [
      "HUR-L2 ESTACIÓN FAITHFUL DREAM",
      "ESPECIALIZACIONES DE MATERIALES",
      "Corundum (C.) +1%",
      "Oro (M.) +10%",
      "Oro (M.) + 1096",
      "PROCESANDO",
      "MATERIALES PRODUCIDOS (CSCU) CALIDAD PRODUCIR",
      "Corundum (C.) +10/0 MATERIALES PRODUCIDOS",
      "QUANT. +20/0 CORUNDUM [FBR] 504 132",
      "CORUNDUM [FBR] 665 19",
      "CORUNDUM [FBR] 886 384",
      "Laranite [FBR] -3%",
      "ALUMINIO [FBR] 511 21",
      "CAPACIDAD DE REFINERIA",
      "TIEMPO RESTANTE 12m 10s"
    ].join("\n");
    const result = parseRefineryOcrText(capture);
    expect(result?.materials.map(row => row.material)).toEqual(["CORUNDUM", "ALUMINIO"]);
    expect(result?.materials[0].qualityBreakdown?.map(row => row.quality)).toEqual([504, 665, 886]);
    expect(result?.materials[0].yieldCscu).toBe(535);
    expect(result?.materials[1]).toMatchObject({ material: "ALUMINIO", quality: 511, yieldCscu: 21 });
  });

  it("supports any number of material rows and groups repeated qualities", () => {
    const capture = [
      "HUR-L2 ESTACIÓN FAITHFUL DREAM", "ORDEN DE 2", "MISC Prospector",
      "Intercambio de Ferron", "MATERIALES PRODUCIDOS",
      "LARANITE [FBR] 510 50 22",
      "TUNGSTENO [FBR] 363 423 190",
      "TUNGSTENO [FBR] 530 103 46",
      "GOLD [FBR] 400 20 9",
      "SAVRILIUM [FBR] 600 30 12",
      "PRECIO TOTAL 200.00 UEC", "PROCESANDO", "TIEMPO RESTANTE 12m 10s"
    ].join("\n");
    const result = parseRefineryOcrText(capture);
    expect(result?.materials.map(row => row.material)).toEqual(["LARANITE", "TUNGSTENO", "GOLD", "SAVRILIUM"]);
    expect(result?.materials).toHaveLength(4);
  });

  it("does not mistake setup order zero or section indices for an active work order", () => {
    expect(parseRefineryOcrText("CONFIGURACION\nORDEN DE 0\nMATERIAS PRIMAS 578\n01\n02")).toBeNull();
    expect(parseRefineryOcrText("PROCESANDO\n01\nTIEMPO DE 17m 20s")).toBeNull();
  });

  it("requires the order number beside ORDEN DE, not a section number elsewhere", () => {
    const fallbackOrder = parseRefineryOcrText([
      "HUR-L2 ESTACIÓN FAITHFUL DREAM", "SECCIÓN 01", "PROCESANDO",
      "MATERIALES PRODUCIDOS", "LARANITE 510 50 22",
      "PRECIO TOTAL 162.00 UEC", "TIEMPO RESTANTE 17m 20s"
    ].join("\n"));
    expect(fallbackOrder?.workOrderNumber).toMatch(/^OCR-[A-F0-9]+$/);
  });

  it("does not create an observation when material rows or timer are missing", () => {
    expect(parseRefineryOcrText("ORDEN DE 1\nPROCESANDO\nTIEMPO DE 17m 20s")).toBeNull();
    expect(parseRefineryOcrText("ORDEN DE 1\nPROCESANDO\nMATERIALES SELECCIONADOS\nLARANITE 510 50 22")).toBeNull();
  });

  it("stores the selected ship on the created refinery queue", () => {
    const observation = parseRefineryOcrText([
      "HUR-L2 ESTACIÓN FAITHFUL DREAM", "ORDEN DE 1", "SELECCIÓN DE MATERIALES",
      "MISC Prospector", "Intercambio de Ferron", "MATERIALES PRODUCIDOS",
      "LARANITE [FBR] 510 50 22", "PRECIO TOTAL 162.00 UEC",
      "PROCESANDO", "TIEMPO RESTANTE 17m 20s"
    ].join("\n"));
    expect(observation).not.toBeNull();
    const activity = applyRefinerySnapshot(null, [observation!]);
    expect(activity?.queues[0].selectedShip).toBe("MISC Prospector");
  });

  it("parses the real Spanish processing-screen OCR without an explicit order number", () => {
    const capture = [
      "// SISTEMA DE REFINERIA C47.02",
      "HUR-L2 ESTACIÓN FAITHFUL DREAM CENTRO DE REFINAMIENTO // MODULO-FD67",
      "ABSOLUTELYGAMETASTIC USUARIO 3.637.057 // FONDOS UEC",
      "ESTACIÓN PERFIL ESPECIALIZACIONES DE MATERIALES PROCESANDO",
      "ORDEN DE",
      "MATERIAL PRODUCIR",
      "DETALLES 01",
      "MATERIALES PRODUCIDOS (CSCCALIDADPRODUC HACER HECHO",
      "LARANITE CFBR] 510 22 23",
      "TUNGSTENO [FBR] 363 190 189 2",
      "TUNGSTENO [FBR] sao 46 47",
      "CAPACIDAD DE REFINERIA",
      "PRODUCIR 3.16 CSCU",
      "SELECCIÓN DE MATERIALES",
      "TIEMPO RESTANTE 17m 7s"
    ].join("\n");
    const result = parseRefineryOcrText(capture);
    expect(result).not.toBeNull();
    expect(result).toMatchObject({
      processing: true, timerText: "17m 7s",
      location: "HUR-L2 ESTACIÓN FAITHFUL DREAM"
    });
    expect(result?.workOrderNumber).toMatch(/^OCR-[A-F0-9]+$/);
    expect(result?.materials).toHaveLength(2);
    expect(result?.materials[0]).toMatchObject({ material: "LARANITE", quality: 510, yieldCscu: 22, yieldScu: 0.22 });
    expect(result?.materials[1]).toMatchObject({ material: "TUNGSTENO", quality: null, yieldCscu: 236, yieldScu: 2.36, toDo: null, done: null });
    expect(result?.materials[1].qualityBreakdown?.map(row => row.quality)).toEqual([363, 530]);
  });
});
  it("reconciles fragmented setup OCR and confirmed material names into one result", () => {
    const setup = [
      "[UBICACIÓN]", "// SISTEMA DE REFINERIA C47.02", "HUR-L2", "ESTACIÓN", "FAITHFUL", "DREAM", "CENTRO", "DE", "REFINAMIENTO",
      "[NAVE / VEHÍCULO]", "SELECCIÓN", "DE", "MATERIALES", "MISC", "Prospector",
      "[PRECIO TOTAL]", "PRRCIO", "TOTAL", "158.00", "UEC",
      "[ESTADO / TEMPORIZADOR]", "TIEMPO", "DE", "31m", "02s",
      "[PROCESAMIENTO / RENDIMIENTO]", "SELECCIÓN", "DE", "PROCESAMIENTO,", "RENDIMIENTO", "Y", "COSTOS", "02", "Intercambio", "de", "Ferron",
      "[TABLA DE MATERIALES]", "RENDIMIENTO", "ALTO", "COSTE", "MODERADO", "MUY", "LENTO",
      "MATERIALES", "SELECCIONADOSALIDAD", "CANTIDA", "PRODUC", "REFINA",
      "UNDUM", "CFBR]", "504", "292", "132", "UNDUM", "(C.)", "[FBRI", "665", "42", "19",
      "UNDIJM", "[FBR]", "886", "847", "384", "MATERIAL", "INERTE", "o", "8",
      "LIMINIO", "CFBR]", "511", "47", "21"
    ].join("\n");
    const confirmed = ["[NOMBRES COMPLETOS DE MATERIALES]", "PROCESANDO", "TIEMPO RESTANTE", "30m", "54s", "CORUNDUM", "CFBRI", "CORUNDUM", "[FBRI", "CORUNDUM", "CFBRI", "ALUMINIO", "CFBRI"].join("\n");
    const result = reconcileRefineryOcr(setup, confirmed);
    expect(result).not.toBeNull();
    expect(result?.observation.processing).toBe(true);
    expect(result?.observation.timerText).toBe("30m 54s");
    expect(result?.observation.location).toContain("HUR-L2");
    expect(result?.observation.selectedShip).toMatch(/PROSPECTOR/i);
    expect(result?.observation.method).toMatch(/Ferron/i);
    expect(result?.observation.materials.map(item=>item.material)).toEqual(["CORUNDUM","ALUMINIO"]);
    expect(result?.observation.materials[0].qualityBreakdown?.map(row => row.quality)).toEqual([504,665,886]);
    expect(result?.observation.materials[0]).toMatchObject({ quantityCscu:1181, yieldCscu:535, quantityScu:118.1, yieldScu:5.35 });
    expect(result?.observation.materials[1]).toMatchObject({ quantityCscu:47, yieldCscu:21 });
    expect(result?.observation.location).toBe("HUR-L2 ESTACIÓN FAITHFUL DREAM");
    expect(result?.confirmedMaterials.map(item=>item.material)).toEqual(["CORUNDUM","ALUMINIO"]);
    expect(result?.observation.totalCostUec).toBe(158);
  });


describe("refinery quote and processing phase boundaries", () => {
  it("saves a quote only when TIEMPO DE has a real, variable countdown", () => {
    const base = [
      "SISTEMA DE REFINERIA C47.02", "HUR-L2 ESTACIÓN FAITHFUL DREAM",
      "SELECCIÓN DE MATERIALES", "MISC Prospector",
      "SELECCIÓN DE PROCESAMIENTO, RENDIMIENTO Y COSTOS", "Intercambio de Ferron",
      "MATERIALES SELECCIONADOS CALIDAD CANTIDAD PRODUC REF",
      "LARANITE [FBR] 510 50 22", "PRECIO TOTAL 1135.00 UEC"
    ];
    expect(parseRefinerySetupSnapshot([...base, "TIEMPO DE", "--"].join("\n"))).toBeNull();
    expect(parseRefinerySetupSnapshot([...base, "TIEMPO DE", "00:00"].join("\n"))).toBeNull();
    expect(parseRefineryOcrText([
      "PROCESANDO", "ORDEN DE 1", "MATERIALES PRODUCIDOS CALIDAD PRODUCIR HACER HECHO",
      "CORUNDUM [FBR] 504 132 102 31", "TIEMPO RESTANTE 00:00"
    ].join("\n"))).toBeNull();
    expect(parseRefinerySetupSnapshot([...base, "TIEMPO DE", "27m 13s"].join("\n"))).not.toBeNull();
    expect(parseRefinerySetupSnapshot([...base, "TIEMPO DE", "1h 02m"].join("\n"))).not.toBeNull();
  });

  it("does not mistake the processing screen countdown for a new quote", () => {
    const processing = [
      "SISTEMA DE REFINERIA C47.02", "HUR-L2 ESTACIÓN FAITHFUL DREAM",
      "PROCESANDO", "ORDEN DE 1", "MATERIALES PRODUCIDOS CALIDAD PRODUCIR HACER HECHO",
      "CORUNDUM [FBR] 504 132 102 31", "ALUMINIO [FBR] 511 21 17 5",
      "TIEMPO RESTANTE 23m 29s"
    ].join("\n");
    expect(parseRefinerySetupSnapshot(processing)).toBeNull();
    expect(parseRefineryOcrText(processing)).not.toBeNull();
  });
});

describe("bilingual refinery OCR phases", () => {
  it("captures the English quote screen and preserves repeated material rows", () => {
    const quote = [
      "REFINERY SYSTEM C47.02", "HUR-L2 STATION FAITHFUL DREAM",
      "MATERIAL SELECTION", "MISC Prospector",
      "PROCESSING SELECTION, YIELD AND COSTS", "Ferron Exchange",
      "MATERIALS SELECTED QUALITY QUANTITY PRODUCE REFINE",
      "TARANITE (C.) [FBR] 310 782 --", "TARANITE (C.) [FBR] 525 71 --",
      "INERT MATERIAL 0 99 0", "HEPHAESTANITE (C.) [FBR] 330 368 --",
      "TOTAL PRICE 158.00 UEC", "TIEMPO DE 27m 13s"
    ].join("\n");
    const result = parseRefinerySetupSnapshot(quote);
    expect(result).not.toBeNull();
    expect(result).toMatchObject({
      location: "HUR-L2 STATION FAITHFUL DREAM",
      selectedShip: "MISC Prospector",
      method: "Ferron Exchange",
      totalCostUec: 158
    });
    expect(result?.materials.map(item => item.material)).toEqual(["TARANITE", "HEPHAESTANITE"]);
    expect(result?.materials[0].qualityBreakdown?.map(row => row.quality)).toEqual([310, 525]);
    expect(result?.materials[0].quantityCscu).toBe(853);
    expect(result?.materials[1].quantityCscu).toBe(368);
  });

  it("accepts English processing labels and queue timer", () => {
    const queue = [
      "REFINERY SYSTEM", "HUR-L2 STATION FAITHFUL DREAM",
      "PROCESSING", "WORK ORDER 1", "PRODUCED MATERIALS QUALITY PRODUCE",
      "TARANITE [FBR] 310 337", "TARANITE [FBR] 525 32",
      "HEPHAESTANITE [FBR] 330 164", "TIME REMAINING 1h 1m"
    ].join("\n");
    const result = parseRefineryOcrText(queue);
    expect(result).not.toBeNull();
    expect(result?.timerText).toBe("1h 1m");
    expect(result?.materials.map(item => item.material)).toEqual(["TARANITE", "HEPHAESTANITE"]);
  });
});

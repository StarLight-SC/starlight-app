import { describe, expect, it } from "vitest";
import { parseRefineryOcrText } from "./refinery-ocr";
import { applyRefinerySnapshot } from "./refinery";

const englishProcessing = `
REFINEMENT CENTER
PROCESSING WORK ORDER 1
DETAILS
MATERIALS YIELDED (SCU) QUALITY YIELD TO DO DONE
GOLD 553 56 57 0
SAVRILIUM 322 241 242 0
SAVRILIUM 878 96 97 0
TIME REMAINING
53m 35s
`;

const spanishFlattenedProcessing = `// SISTEMA DE REFINERIA C47.02 HUR-L2 ESTACIÓN FAITHFUL DREAM // MODULO-FD67 CENTRO DE REFINAMIENTO // USUARIO ABSOLUTELYGAMETASTIC // FONDOS 3.637,057 UEC ESTACIÓN PERFIL / ESPECIALIZACIONES DE MATERIALES MATERIAL Corundum (C.) QUANT. Oro (M.) Laranite [FBR] Taranite [FBR] Cobre (M.) / CAPACIDAD DE REFINERIA ORDEN DE PROCESANDO 1 PRODUCIR -3% -3% 01 MATERIALES PRODUCIDOS (CSCU) CALIDAD PRODUCIR HACER HECHO LARANITE [FBR] 510 22 23 0 TUNGSTENO [FBR] 363 190 189 2 TUNGSTENO [FBR] 530 46 47 0 PRODUCIR TIEMPO RESTANTE 7.13 02 16m 51s Seleccione la opción de almacenamiento DETENER RECOGER`;

const screenshotProcessingLines = [
  "SISTEMA DE REFINERIA C47.02",
  "HUR-L2 ESTACIÓN FAITHFUL DREAM",
  "MODULO-FD67 CENTRO DE REFINAMIENTO",
  "USUARIO ABSOLUTELYGAMETASTIC FONDOS 3.637,219 UEC",
  "ESPECIALIZACIONES DE MATERIALES",
  "Corundum (C.) +1%",
  "Oro (M.) [FBR] +1%",
  "Laranite (C.) [FBR] -1%",
  "Taranite (C.) [FBR] -3%",
  "Cobre (M.) [FBR] -3%",
  "CONFIGURACION ORDEN DE 0",
  "MATERIAS PRIMAS EN MANIFIESTO 578 PARA REFINAR 578",
  "SELECCIÓN DE PROCESAMIENTO RENDIMIENTO Y COSTOS",
  "Intercambio de Ferron",
  "RENDIMIENTO ALTO COSTE MODERADO MUY LENTO",
  "MATERIALES SELECCIONADOS CALIDAD CANTIDAD PRODUC REFINA",
  "LARANITE (C.) [FBR] 510 50 22",
  "TUNGSTENO (M.) [FBR] 363 423 190",
  "TUNGSTENO (M.) [FBR] 530 103 46",
  "MATERIAL INERTE 0 238 0",
  "PRECIO TOTAL 162.00 UEC",
  "PROCESANDO 03",
  "TIEMPO DE 17m 20s"
].join("\n");

describe("refinery OCR text parser", () => {
  it("isolates material rows from the specialization panel in screenshot OCR lines", () => {
    const result = parseRefineryOcrText(screenshotProcessingLines);
    expect(result).toMatchObject({
      workOrderNumber: "03",
      processing: true,
      timerText: "17m 20s",
      method: "Intercambio de Ferron",
      totalCostUec: 162,
      location: "HUR-L2 ESTACIÓN FAITHFUL DREAM"
    });
    expect(result?.materials).toHaveLength(3);
    expect(result?.materials.map(row => row.material)).toEqual([
      "LARANITE (C.)",
      "TUNGSTENO (M.)",
      "MATERIAL INERTE"
    ]);
    expect(result?.materials[1]).toMatchObject({ quality: null, quantityCscu: 526 });
    expect(result?.materials[1].qualityBreakdown?.map(row => [row.quality, row.quantityCscu])).toEqual([[363, 423], [530, 103]]);
    expect(result?.rawOcrText).toContain("ESPECIALIZACIONES DE MATERIALES");
  });

  it("parses the confirmed processing panel with material names and four live columns", () => {
    const capture = [
      "HUR-L2 ESTACIÓN FAITHFUL DREAM CENTRO DE REFINAMIENTO",
      "PROCESANDO",
      "ORDEN DE 1",
      "DETALLES 01",
      "MATERIALES PRODUCIDOS (CSCU) CALIDAD PRODUC HACER HECHO",
      "LARANITE [FBR] 510 22 23 0",
      "TUNGSTENO [FBR] 363 190 189 2",
      "TUNGSTENO [FBR] 530 46 47 0",
      "PRODUCIR 3.16 CSCU",
      "PROCESANDO 02",
      "TIEMPO RESTANTE 17m 7s",
    ].join("\n");
    const result = parseRefineryOcrText(capture);
    expect(result).toMatchObject({ workOrderNumber: "1", processing: true, timerText: "17m 7s" });
    expect(result?.materials).toHaveLength(2);
    expect(result?.materials[0]).toMatchObject({ material: "LARANITE", quality: 510, yieldScu: 0.22, toDo: 0.23, done: 0 });
    expect(result?.materials[1]).toMatchObject({ material: "TUNGSTENO", quality: null, yieldScu: 2.36, toDo: 2.36, done: 0.02, yieldCscu: 236, toDoCscu: 236, doneCscu: 2 });
    expect(result?.materials[1].qualityBreakdown?.map(row => row.quality)).toEqual([363, 530]);
  });

  it("recognizes English processing orders and groups repeated material grades", () => {
    const result = parseRefineryOcrText(englishProcessing);
    expect(result).toMatchObject({ workOrderNumber: "1", processing: true, timerText: "53m 35s" });
    expect(result?.materials).toHaveLength(2);
    expect(result?.materials[1]).toMatchObject({ material: "SAVRILIUM", quality: null, yieldScu: 3.37, toDo: 3.39, done: 0 });
    expect(result?.materials[1].qualityBreakdown).toHaveLength(2);
  });

  it("recognizes flattened Spanish OCR and groups Tungsteno into one material", () => {
    const result = parseRefineryOcrText(spanishFlattenedProcessing);
    expect(result).toMatchObject({ workOrderNumber: "1", processing: true, timerText: "16m 51s", location: "HUR-L2 ESTACIÓN FAITHFUL DREAM" });
    expect(result?.materials).toHaveLength(2);
    expect(result?.materials[1]).toMatchObject({ material: "TUNGSTENO", quality: null, yieldScu: 2.36, toDo: 2.36, done: 0.02, yieldCscu: 236, toDoCscu: 236, doneCscu: 2 });
    expect(result?.materials[1].qualityBreakdown).toHaveLength(2);
  });

  it("parses the refinery selection screen in cSCU and groups repeated materials", () => {
    const capture = "SELECCION DE PROCESAMIENTO RENDIMIENTO Y COSTOS Intercambio de Ferron RENDIMIENTO ALTO COSTE MODERADO MUY LENTO MATERIALES SELECCIONADOS CALIDAD CANTIDAD PRODUC REFINA LARANITE (C.) [FBR] 510 50 22 TUNGSTENO (M.) [FBR] 363 423 190 TUNGSTENO (M.) [FBR] 530 103 46 MATERIAL INERTE 0 238 0 PRECIO TOTAL 162.00 UEC PROCESANDO 03 TIEMPO DE 17m 20s";
    const result = parseRefineryOcrText(capture);
    expect(result).toMatchObject({ workOrderNumber: "03", processing: true, timerText: "17m 20s", method: "Intercambio de Ferron", totalCostUec: 162 });
    expect(result?.materials).toHaveLength(3);
    expect(result?.materials[0]).toMatchObject({ material: "LARANITE (C.)", quantityCscu: 50, quantityScu: 5, yieldScu: 0.22 });
    expect(result?.materials[1]).toMatchObject({ material: "TUNGSTENO (M.)", quantityCscu: 526, quantityScu: 52.6, yieldScu: 2.36, quality: null });
    expect(result?.materials[1].qualityBreakdown?.map(row => row.quality)).toEqual([363, 530]);
    expect(result?.materials[2]).toMatchObject({ material: "MATERIAL INERTE", quantityCscu: 238, quantityScu: 23.8, yieldScu: 0 });
    expect(result?.materials[2]).toMatchObject({ material: "MATERIAL INERTE", quantityCscu: 238 });
    expect(result?.rawOcrText).toContain("MATERIALES SELECCIONADOS");
  });

  it("recognizes a completed Spanish work order as a terminal observation", () => {
    expect(parseRefineryOcrText("CENTRO DE REFINAMIENTO TERMINADO ORDEN DE 1 ORDEN DE TRABAJO COMPLETADA")).toMatchObject({
      workOrderNumber: "1", processing: false, materials: []
    });
  });

  it("does not create an observation from a setup screen", () => {
    expect(parseRefineryOcrText("SETUP WORK ORDER 0 PROCESSING TIME 53m 38s")).toBeNull();
    expect(parseRefineryOcrText("CONFIGURACIÓN ORDEN DE 0 TIEMPO 17m 20s")).toBeNull();
  });

  it("rejects incomplete processing frames without material rows", () => {
    expect(parseRefineryOcrText("PROCESSING WORK ORDER 1 TIME REMAINING 53m 35s")).toBeNull();
  });
});

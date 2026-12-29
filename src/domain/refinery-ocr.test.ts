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

describe("refinery OCR text parser", () => {
  it("recognizes English processing orders and groups repeated material grades", () => {
    const result = parseRefineryOcrText(englishProcessing);
    expect(result).toMatchObject({ workOrderNumber: "1", processing: true, timerText: "53m 35s" });
    expect(result?.materials).toHaveLength(2);
    expect(result?.materials[1]).toMatchObject({ material: "SAVRILIUM", quality: null, yieldScu: 337, toDo: 339, done: 0 });
    expect(result?.materials[1].qualityBreakdown).toHaveLength(2);
  });

  it("recognizes flattened Spanish OCR and groups Tungsteno into one material", () => {
    const result = parseRefineryOcrText(spanishFlattenedProcessing);
    expect(result).toMatchObject({ workOrderNumber: "1", processing: true, timerText: "16m 51s", location: "HUR-L2 ESTACIÓN FAITHFUL DREAM" });
    expect(result?.materials).toHaveLength(2);
    expect(result?.materials[1]).toMatchObject({ material: "TUNGSTENO", quality: null, yieldScu: 236, toDo: 236, done: 2 });
    expect(result?.materials[1].qualityBreakdown).toHaveLength(2);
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

import type { RefineryQueueObservation, RefineryMaterialLine } from "./refinery";
function cleanLine(value:string){return value.replace(/[|]/g,"I").replace(/\s+/g," ").trim();}
function normalizeMaterial(value:string){return value.normalize("NFKD").replace(/[\u0300-\u036f]/g,"").toLocaleLowerCase().replace(/\s+/g," ").trim();}
function parseTimer(text:string){return text.match(/\b(?:(?:\d{1,2}h\s*)?(?:\d{1,2}m\s*)?\d{1,2}s|\d{1,3}:\d{2}(?::\d{2})?)\b/i)?.[0]?.trim()??null;}
function parseMaterials(lines:string[]):RefineryMaterialLine[]{
 const grouped=new Map<string,RefineryMaterialLine>();
 const start=lines.findIndex(line=>/MATERIALES?\s+SELECCIONADOS|SELECTED\s+MATERIALS/i.test(line));
 const end=lines.findIndex((line,index)=>index>start&&/PRECIO\s+TOTAL|TOTAL\s+PRICE/i.test(line));
 if(start<0)return [];
 for(const line of lines.slice(start+1,end>start?end:undefined)){
  const match=line.match(/^(.+?)\s+(\d{1,4})\s+(\d{1,5})\s+(\d{1,5})$/i); if(!match)continue;
  const name=match[1].replace(/^(?:(?:CALIDAD|QUALITY|CANTIDAD|QUANT(?:ITY)?|PRODUC(?:IR)?|YIELD|REFINA)\s+)+/i,"").replace(/\s*\[(?:FBR|RMC|BEX|HFP|CRU|ARC|MIC|GEO)\]$/i,"").trim();
  if(!name||/^(?:MATERIAL\s+INERTE|INERT\s+MATERIAL)$/i.test(name)||/^(MATERIAL|MATERIALES|SELECCIONADOS|CALIDAD|CANTIDAD|PRODUC|REFINA)$/i.test(name))continue;
  const quality=Number(match[2]),quantityCscu=Number(match[3]),producedCscu=Number(match[4]);
  const quantityScu=Math.round(quantityCscu/10*100)/100,yieldScu=Math.round(producedCscu/100*100)/100,key=normalizeMaterial(name);
  const grade={quality,quantityCscu,quantityScu,yieldScu,toDo:null,done:null,yieldCscu:producedCscu};
  const existing=grouped.get(key);
  if(existing){
   existing.qualityBreakdown=[...(existing.qualityBreakdown??[{quality:existing.quality,quantityCscu:existing.quantityCscu,quantityScu:existing.quantityScu,yieldScu:existing.yieldScu,toDo:existing.toDo,done:existing.done,yieldCscu:existing.yieldCscu}]),grade];
   existing.quality=null; existing.quantityCscu=(existing.quantityCscu??0)+quantityCscu;
   existing.quantityScu=Math.round(((existing.quantityScu??0)+quantityScu)*100)/100;
   existing.yieldScu=Math.round(((existing.yieldScu??0)+yieldScu)*100)/100;
   existing.yieldCscu=(existing.yieldCscu??0)+producedCscu;
  }else grouped.set(key,{material:name,quality,quantityCscu,quantityScu,yieldScu,toDo:null,done:null,yieldCscu:producedCscu});
 }
 return [...grouped.values()];
}
function extractLocation(lines:string[]){
 const line=lines.find(item=>/\b(?:HUR|ARC|CRU|MIC|PYR)[ -]?L?\d?\s+(?:ESTACI[ÓO]N|STATION)\b/i.test(item));
 if(!line)return null;
 const match=line.match(/((?:HUR|ARC|CRU|MIC|PYR)[ -]?L?\d?\s+(?:ESTACI[ÓO]N|STATION)\s+[A-ZÁÉÍÓÚÜÑ][A-ZÁÉÍÓÚÜÑ /-]{2,35}?)(?=\s*(?:CENTRO\s+DE\s+REFINAMIENTO|M[ÓO]DULO\b|MODULE\b|\/)|$)/i);
 return match?.[1]?.replace(/\s+/g," ").trim()??null;
}
function extractSelectedShip(lines:string[]){
 const start=lines.findIndex(line=>/SELECCI[ÓO]N\s+DE\s+MATERIALES|MATERIAL\s+SELECTION/i.test(line));
 if(start<0)return null;
 const end=lines.findIndex((line,index)=>index>start&&/SELECCI[ÓO]N\s+DE\s+PROCESAMIENTO|PROCESSING\s+SELECTION|MATERIALES?\s+SELECCIONADOS/i.test(line));
 const section=lines.slice(start,end>start?end:Math.min(lines.length,start+5));
 const shipLine=section.find(line=>/\b(?:MISC\s+)?PROSPECTOR\b/i.test(line));
 return shipLine?.match(/\b(?:MISC\s+)?PROSPECTOR\b/i)?.[0]?.replace(/\s+/g," ")??null;
}
function extractWorkOrderNumber(lines:string[]){
 for(const line of lines){const match=line.match(/^ORDEN\s+DE\s*[:#-]?\s*(\d{1,3})$/i);if(match)return match[1];}
 return null;
}
/** Reads only location, selected ship, processing method, material rows, total cost and processing timer. */
export function parseRefineryOcrText(text:string):RefineryQueueObservation|null{
 const lines=text.split(/\r?\n/).map(cleanLine).filter(Boolean);
 const workOrderNumber=extractWorkOrderNumber(lines); if(!workOrderNumber)return null;
 const processingIndex=lines.findIndex(line=>/^(?:\/\/\s*)?(?:PROCESANDO|PROCESSING)\b/i.test(line)); if(processingIndex<0)return null;
 const timerIndex=lines.findIndex((line,index)=>index>=processingIndex&&/TIEMPO\s+(?:DE|RESTANTE)|TIME\s+REMAINING/i.test(line)); if(timerIndex<0)return null;
 const timerText=parseTimer(lines.slice(timerIndex,timerIndex+3).join(" ")); if(!timerText)return null;
 const materials=parseMaterials(lines); if(!materials.length)return null;
 const methodLine=lines.find(line=>/Intercambio\s+de\s+Ferron|Ferron\s+Exchange/i.test(line));
 const costLine=lines.find(line=>/PRECIO\s+TOTAL|TOTAL\s+PRICE/i.test(line));
 const costMatch=costLine?.match(/(?:PRECIO\s+TOTAL|TOTAL\s+PRICE)\s*:?\s*([\d.,]+)/i);
 const totalCostUec=costMatch?Number(costMatch[1].replace(/\.(?=\d{3}(?:\D|$))/g,"").replace(",", ".")):null;
 return {workOrderNumber,processing:true,timerText,method:methodLine?.match(/Intercambio\s+de\s+Ferron|Ferron\s+Exchange/i)?.[0]??null,location:extractLocation(lines),selectedShip:extractSelectedShip(lines),materials,totalCostUec:Number.isFinite(totalCostUec)?totalCostUec:null,rawOcrText:text};
}

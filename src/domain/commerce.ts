export type TransactionKind = "buy" | "sell";
export type ActivityCategory = "comercio" | "mineria_terrestre" | "mineria_espacial" | "salvamento" | "sin_clasificar";
export const ACTIVITY_CATEGORIES: { value: ActivityCategory; label: string }[] = [
 { value: "comercio", label: "Comercio" },
 { value: "mineria_terrestre", label: "Minería terrestre" },
 { value: "mineria_espacial", label: "Minería espacial" },
 { value: "salvamento", label: "Salvamento" },
 { value: "sin_clasificar", label: "Sin clasificar" },
];
import commodityCatalog from "./commodity-catalog.json";
export const COMMODITY_NAMES: Record<string, string> = commodityCatalog;
export interface CommerceEvent { activityCategory: ActivityCategory; id:string; timestamp:string|null; kind:TransactionKind; commodityGuid:string|null; commodityName:string|null; terminalId:string|null; location:string|null; amountUec:number|null; shopPricePerCentiScu:number|null; rawQuantity:number|null; rawQuantityUnit:"cSCU"|"units"|"unknown"; boxSizeScu:number|null; unitAmount:number|null; scu:number|null; sourceLine:number; raw:string; }
function normalizeTerminal(value:string|null):string|null { if(!value)return null; return value.replace(/^SCShop_CommEx_Transfers_/,"").replace(/^SCShop_/,"").replace(/_/g," ").trim()||null; }
const numberField=(line:string,key:string):number|null=>{const match=line.match(new RegExp(String.raw`\b${key}\[([+-]?[\d.]+)`));if(!match)return null;const value=Number(match[1]);return Number.isFinite(value)?value:null;};
const stringField=(line:string,key:string):string|null=>{const match=line.match(new RegExp(String.raw`\b${key}\[([^\]]*)\]`));return match?.[1]?.trim()||null;};
function normalizeQuantity(kind:TransactionKind,quantity:number|null){if(quantity===null)return{scu:null,unit:"unknown" as const};if(kind==="buy")return{scu:quantity/100,unit:"cSCU" as const};return{scu:quantity,unit:"units" as const};}
function extractTimestamp(line:string):string|null {
 const iso=line.match(/<((?:19|20)\d{2}-\d{2}-\d{2})T(\d{2}:\d{2})(?::(\d{2})(?:\.\d+)?)?(Z?)>/);
 if(iso)return iso[1]+"T"+iso[2]+":"+(iso[3]??"00")+(iso[4]||"Z");
 const local=line.match(/<((?:19|20)\d{2}-\d{2}-\d{2})[ T](\d{2}:\d{2})/);
 return local?local[1]+"T"+local[2]+":00Z":null;
}
export function parseCommerceLine(line:string,sourceLine:number):CommerceEvent|null {const buy=line.includes("SendCommodityBuyRequest");const sell=line.includes("SendCommoditySellRequest");if(!buy&&!sell)return null;const kind:TransactionKind=buy?"buy":"sell";const rawQuantity=numberField(line,"quantity");const normalized=normalizeQuantity(kind,rawQuantity);const guid=stringField(line,"resourceGUID");return{activityCategory:"sin_clasificar",id:`${sourceLine}:${kind}:${guid??"unknown"}`,timestamp:extractTimestamp(line),kind,commodityGuid:guid,commodityName:guid?COMMODITY_NAMES[guid]??null:null,terminalId:normalizeTerminal(stringField(line,"shopName")),location:null,amountUec:numberField(line,buy?"price":"amount"),shopPricePerCentiScu:numberField(line,"shopPricePerCentiSCU"),rawQuantity,rawQuantityUnit:normalized.unit,boxSizeScu:numberField(line,"boxSize"),unitAmount:numberField(line,"unitAmount"),scu:normalized.scu,sourceLine,raw:line};}
export function parseCommerceLog(content:string):CommerceEvent[]{return content.split(/\r?\n/).flatMap((line,index)=>{const event=parseCommerceLine(line,index+1);return event?[event]:[];});}
export interface CommodityActivity{commodityGuid:string;buyScu:number;sellScu:number;buyUec:number;sellUec:number;buyRequests:number;sellRequests:number;}
export function summarizeCommodityActivity(events:CommerceEvent[]):CommodityActivity[]{const groups=new Map<string,CommodityActivity>();for(const event of events){const guid=event.commodityGuid;if(!guid)continue;const group=groups.get(guid)??{commodityGuid:guid,buyScu:0,sellScu:0,buyUec:0,sellUec:0,buyRequests:0,sellRequests:0};if(event.kind==="buy"){group.buyRequests++;group.buyScu+=event.scu??0;group.buyUec+=event.amountUec??0;}else{group.sellRequests++;group.sellScu+=event.scu??0;group.sellUec+=event.amountUec??0;}groups.set(guid,group);}return[...groups.values()];}

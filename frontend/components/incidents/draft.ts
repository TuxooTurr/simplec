import type { IncBuilt, IncMessage, IncPriority } from "@/lib/incidentGenApi";

/** Инцидент на экране: сообщение Sber ESM + то, что в Kafka не уходит. */
export interface Draft {
  key: number;
  /** Описание из списка («вид:id»); пусто — свой текст. */
  event: string;
  message: IncMessage;
  instruction: string;
  withInstruction: boolean;
  /** Даты правили руками — при отправке время не сдвигается. */
  datesEdited: boolean;
}

let seq = 0;
export const newDraft = (b: Pick<IncBuilt, "message"> & Partial<IncBuilt>, withInstruction = false): Draft =>
  ({ key: ++seq, event: b.event ?? "", message: b.message, instruction: b.instruction ?? "", withInstruction, datesEdited: false });
export const copyDraft = (d: Draft): Draft => ({ ...d, key: ++seq, message: freshNumber(structuredClone(d.message)) });

export const ciOf = (m: IncMessage) => String((m.itService as { code?: string } | null | undefined)?.code ?? "");
export const priorityOf = (m: IncMessage) => String(m.priorityCode ?? "") as IncPriority;

/** Новый номер и id: повторная отправка с прежним номером обновила бы тот же инцидент. */
export function freshNumber(m: IncMessage): IncMessage {
  // randomUUID есть только на https и localhost; Shark открывают и по http-адресу стенда
  const b = Array.from({ length: 16 }, () => Math.floor(Math.random() * 256));
  b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.map(x => x.toString(16).padStart(2, "0")).join("");
  const id = `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  return { ...m, id, businessId: `INC${String(Math.floor(Math.random() * 1e10)).padStart(10, "0")}` };
}

/** Чего не хватает инциденту для отправки; пусто — готов. */
export function draftError(d: Draft): string {
  const m = d.message;
  if (!ciOf(m)) return "не выбрана КЭ";
  if (!String(m.title ?? "").trim()) return "пустой заголовок";
  if (!String(m.businessId ?? "").trim()) return "нет номера";
  return "";
}

export const PRIORITY_LABEL: Record<IncPriority, string> = { LOW: "Низкий", MEDIUM: "Средний", HIGH: "Высокий", CRITICAL: "Критический" };

export function plural(n: number, one: string, few: string, many: string) {
  const m10 = n % 10, m100 = n % 100;
  return m10 === 1 && m100 !== 11 ? one : m10 >= 2 && m10 <= 4 && (m100 < 10 || m100 >= 20) ? few : many;
}

/**
 * Генератор чата по инциденту — backend/api/incident_chat.py.
 * Чат ассистента с номером INC_NUM_FOR_CHAT (счётчик генератора) → инцидент с введённым номером канальному агенту,
 * тот же contextId. Услуги — общие с генератором инцидентов (getIncCatalog).
 */

import { call } from "./incidentGenApi";

export interface ChatSettings {
  kafka_connection_id: string;
  topic: string;
  partition: number | null;
  sender: string;
  assistant_agent: string;
  channel_agent: string;
  sender_id_aef: string;
  event_object_id: number;
  chat_title: string;
  chat_description: string;
  wait_sec: number;
  /** Следующий номер чата числом: 31 → IM00000031. */
  next_chat: number;
}

export interface ChatBasket {
  id: string; name: string; icon: string; cis: string[];
  /** Свой номер инцидента; пусто — номер из формы в момент отправки. */
  inc: string;
  description: string;
  process: boolean;
  updated_at?: string;
}
export type ChatBasketBody = Omit<ChatBasket, "id" | "updated_at">;

export interface ChatState { settings: ChatSettings; next_chat_number: string; baskets: ChatBasket[] }

export interface ChatResult {
  ci: string; name: string;
  /** INC_NUM_FOR_CHAT — номер в заголовке созданного чата. */
  chat: string;
  /** Номер инцидента, переданный агенту на обработку; пусто — только чат. */
  inc: string;
  context_id: string;
  chat_offset?: number | null; chat_error?: string | null;
  process_offset?: number | null; process_error?: string | null;
}
export interface ChatRun { id: string; at: string; name: string; topic: string; inc: string; process: boolean; results: ChatResult[] }

export interface ChatSend { cis: string[]; inc: string; description: string; process: boolean }

export const getChatState = () => call<ChatState>("/api/incident-chat/state");
export const saveChatSettings = (s: ChatSettings) => call<ChatState>("/api/incident-chat/settings", "PUT", s);
export const sendChat = (body: ChatSend) => call<ChatRun>("/api/incident-chat/send", "POST", body);
export const getChatHistory = () => call<{ history: ChatRun[] }>("/api/incident-chat/history");
export const clearChatHistory = () => call<{ history: ChatRun[] }>("/api/incident-chat/history", "DELETE");
export const addChatBasket = (b: ChatBasketBody) => call<{ baskets: ChatBasket[]; id: string }>("/api/incident-chat/baskets", "POST", b);
export const editChatBasket = (id: string, b: ChatBasketBody) =>
  call<{ baskets: ChatBasket[]; id: string }>(`/api/incident-chat/baskets/${encodeURIComponent(id)}`, "PUT", b);
export const deleteChatBasket = (id: string) => call<{ baskets: ChatBasket[] }>(`/api/incident-chat/baskets/${encodeURIComponent(id)}`, "DELETE");
export const sendChatBasket = (id: string, inc: string) =>
  call<ChatRun>(`/api/incident-chat/baskets/${encodeURIComponent(id)}/send`, "POST", { inc });

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ChatSessionSchema, type ChatSession } from "@swarmview/protocol";

export interface ChatState {
  sessions: ChatSession[];
}

export const MAX_CHAT_SESSIONS = 50;
export const MAX_CHAT_MESSAGES = 200;

const EMPTY: ChatState = { sessions: [] };

function fileFor(dataDir: string): string {
  return join(dataDir, "chats.json");
}

/** Loads persisted chat sessions; corrupt or missing data yields an empty list. */
export function loadChats(dataDir: string): ChatState {
  const file = fileFor(dataDir);
  if (!existsSync(file)) return { sessions: [] };
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as { sessions?: unknown };
    if (!Array.isArray(raw.sessions)) return { sessions: [] };
    const sessions = raw.sessions.flatMap((item) => {
      const parsed = ChatSessionSchema.safeParse(item);
      if (!parsed.success) return [];
      return [{ ...parsed.data, messages: parsed.data.messages.slice(-MAX_CHAT_MESSAGES) }];
    });
    return { sessions: sessions.slice(0, MAX_CHAT_SESSIONS) };
  } catch {
    return { ...EMPTY };
  }
}

export function saveChats(dataDir: string, state: ChatState): void {
  if (!existsSync(dataDir)) mkdirSync(dataDir, { recursive: true });
  writeFileSync(fileFor(dataDir), JSON.stringify(state, null, 2), "utf8");
}

/** Inserts or replaces a session, keeping the most recent sessions first. */
export function upsertChatSession(state: ChatState, session: ChatSession): ChatState {
  const next: ChatSession = { ...session, messages: session.messages.slice(-MAX_CHAT_MESSAGES) };
  const sessions = [next, ...state.sessions.filter((item) => item.id !== session.id)].slice(0, MAX_CHAT_SESSIONS);
  return { sessions };
}

export function deleteChatSession(state: ChatState, sessionId: string): ChatState {
  return { sessions: state.sessions.filter((item) => item.id !== sessionId) };
}

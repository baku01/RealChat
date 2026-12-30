import { invoke } from "@tauri-apps/api/core";

export interface Session {
  server: string;
  token: string;
}

/** A sessão fica no cofre de credenciais do sistema, nunca no armazenamento do webview. */
export async function loadSession(): Promise<Session | null> {
  const saved = await invoke<string | null>("session_load");
  if (!saved) return null;
  const { server, token } = JSON.parse(saved) as Partial<Session>;
  return typeof server === "string" && typeof token === "string" ? { server, token } : null;
}

export const saveSession = (session: Session): Promise<void> =>
  invoke("session_save", { value: JSON.stringify(session) });

export const clearSession = (): Promise<void> => invoke("session_clear");

const LOCAL = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Aceita o endereço sem protocolo. HTTP só é permitido para um servidor na própria máquina. */
export function normalizeServer(input: string): string | null {
  const text = input.trim();
  const url = URL.parse(/^https?:\/\//i.test(text) ? text : `https://${text}`);
  if (!url || !url.hostname || url.username || url.password) return null;
  if (url.protocol !== "https:" && !LOCAL.has(url.hostname)) return null;
  return url.origin;
}

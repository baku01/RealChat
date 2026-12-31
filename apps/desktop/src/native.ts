import { invoke } from "@tauri-apps/api/core";

/** Abre no navegador do sistema. Só HTTPS sai do app; a parte nativa confere de novo. */
export async function openExternal(url: string): Promise<void> {
  if (URL.parse(url)?.protocol === "https:") await invoke("open_external", { url });
}

/** Pergunta onde salvar. Devolve falso se a pessoa cancelar. */
export const saveText = (name: string, text: string): Promise<boolean> => invoke("save_text", { name, text });

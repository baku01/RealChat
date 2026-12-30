import { useCallback, useEffect, useState } from "react";
import type { ErrorCode } from "@lume/contracts";
import { createClient, errorCode } from "@lume/ui";

export const client = createClient("");

/** Carrega uma lista e avisa a tela principal quando a sessão terminou. */
export function useLoad<T>(load: () => Promise<T>) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<ErrorCode | "network" | null>(null);
  const reload = useCallback(async () => {
    try {
      setData(await load());
      setError(null);
    } catch (caught) {
      const code = errorCode(caught);
      setError(code);
      if (code === "unauthenticated") dispatchEvent(new Event("lume:session-ended"));
    }
  }, [load]);
  useEffect(() => void reload(), [reload]);
  return { data, error, reload };
}

import { useEffect, useState } from "react";
import type { AuditEntry, ErrorCode } from "@lume/contracts";
import { errorCode, Notice, Select, useText } from "@lume/ui";
import { client } from "./client.ts";

const ACTIONS = [
  "login.succeeded",
  "login.failed",
  "logout",
  "password.changed",
  "user.created",
  "user.updated",
  "user.deleted",
  "key.created",
  "key.updated",
  "key.revoked",
  "provider.connected",
  "provider.disconnected",
  "provider.updated",
  "agent.tool",
  "agent.permission",
  "agent.finished",
  "conversation.shared",
];

export function AuditView() {
  const { t, date, action: actionName, error: errorText } = useText();
  const [action, setAction] = useState("");
  const [entries, setEntries] = useState<AuditEntry[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [error, setError] = useState<ErrorCode | "network" | null>(null);

  function fail(caught: unknown) {
    const code = errorCode(caught);
    setError(code);
    if (code === "unauthenticated") dispatchEvent(new Event("lume:session-ended"));
  }

  useEffect(() => {
    // Ignora a resposta de um filtro que já foi trocado.
    let current = true;
    setEntries(null);
    setError(null);
    client.audit({ action }).then(
      (page) => {
        if (!current) return;
        setEntries(page.entries);
        setNext(page.next);
      },
      (caught) => current && fail(caught),
    );
    return () => {
      current = false;
    };
  }, [action]);

  async function loadMore() {
    if (!next) return;
    try {
      const page = await client.audit({ action, before: next });
      setEntries((shown) => [...(shown ?? []), ...page.entries]);
      setNext(page.next);
    } catch (caught) {
      fail(caught);
    }
  }

  return (
    <section>
      <div className="title">
        <h1>{t("audit")}</h1>
        <Select
          label={t("action")}
          value={action}
          onChange={setAction}
          options={[{ value: "", label: t("allActions") }, ...ACTIONS.map((name) => ({ value: name, label: actionName(name) }))]}
        />
      </div>
      {error && <Notice>{errorText(error)}</Notice>}
      {!entries && !error && <p>{t("loading")}</p>}
      {entries?.length === 0 && <p className="muted">{t("noAudit")}</p>}
      {entries && entries.length > 0 && (
        <div className="table">
          <table>
            <thead>
              <tr>
                <th>{t("when")}</th>
                <th>{t("who")}</th>
                <th>{t("action")}</th>
                <th>{t("details")}</th>
                <th>IP</th>
              </tr>
            </thead>
            <tbody>
              {entries.map((entry) => (
                <tr key={entry.id}>
                  <td>{date(entry.at)}</td>
                  <td>{entry.actorEmail ?? "CLI"}</td>
                  <td>{actionName(entry.action)}</td>
                  <td className="detail">
                    {Object.entries(entry.detail)
                      .map(([key, value]) => `${key}: ${value === null ? "-" : String(value)}`)
                      .join(", ")}
                  </td>
                  <td>{entry.ip}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {next && <button onClick={loadMore}>{t("loadMore")}</button>}
    </section>
  );
}

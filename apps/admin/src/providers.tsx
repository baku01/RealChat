import { useId, useState } from "react";
import { PROVIDER_NAMES, type ProviderSettings } from "@lume/contracts";
import { Notice, Select, useSubmit, useText } from "@lume/ui";
import { client, useLoad } from "./client.ts";

function ProviderForm({ settings }: { settings: ProviderSettings }) {
  const { t, error: errorText } = useText();
  const id = useId();
  const [enabled, setEnabled] = useState(settings.enabled);
  const [text, setText] = useState(settings.models.join("\n"));
  const [defaultModel, setDefaultModel] = useState(settings.defaultModel ?? "");
  const [saved, setSaved] = useState(false);
  const models = [...new Set(text.split("\n").map((line) => line.trim()).filter(Boolean))];
  const chosen = models.includes(defaultModel) ? defaultModel : "";
  const { busy, error, submit } = useSubmit(async () => {
    setSaved(false);
    await client.updateProvider(settings.id, { enabled, models, defaultModel: chosen || null });
    setSaved(true);
  });
  return (
    <form onSubmit={submit} onChange={() => setSaved(false)}>
      <h2>{PROVIDER_NAMES[settings.id]}</h2>
      <label className="check">
        <input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} />
        {t("enabled")}
      </label>
      <div className="field">
        <label htmlFor={id}>{t("models")}</label>
        <textarea id={id} rows={4} spellCheck={false} aria-describedby={`${id}-hint`} value={text} onChange={(event) => setText(event.target.value)} />
        <small id={`${id}-hint`}>{t("modelsHint")}</small>
      </div>
      <Select
        label={t("defaultModel")}
        value={chosen}
        onChange={setDefaultModel}
        options={[{ value: "", label: t("cliDefault") }, ...models.map((model) => ({ value: model, label: model }))]}
      />
      {error && <Notice>{errorText(error)}</Notice>}
      {saved && <Notice kind="success">{t("saved")}</Notice>}
      <div className="actions">
        <button className="primary" disabled={busy}>
          {t("save")}
        </button>
      </div>
    </form>
  );
}

export function ProvidersView() {
  const { t, error: errorText } = useText();
  const { data, error } = useLoad(client.providerSettings);
  return (
    <section className="narrow">
      <h1>{t("providers")}</h1>
      <p>{t("providersText")}</p>
      {error && <Notice>{errorText(error)}</Notice>}
      {!data && !error && <p>{t("loading")}</p>}
      {data?.map((settings) => <ProviderForm key={settings.id} settings={settings} />)}
    </section>
  );
}

import { useEffect, useState } from "react";
import { DEFAULT_PREVIEW_SETTINGS, houseFeatures, previewSettings, houseFeatureSettingsSchema, type FeatureSwitches as WorkspaceFeatures, type PreviewSettings } from "../../src/core/house-features";
import { api, type FeatureView, type WorkspaceView } from "../api";
import { ChoiceList, SwitchList, TextField } from "./fields";
import { Cluster, FormGrid, Section } from "./layout";
import { Link } from "./link";
import { workspacePath, type WorkspaceTab } from "../router";
import { written } from "./section";

/**
 * The own page of each of Household's features that has one, where a feature that is on leads. A plugin's switch has
 * none here, but the one the HTTP channel plugin keeps from before it was one: its endpoints are on Channels.
 */
const PAGES: Readonly<Record<string, { page: WorkspaceTab; pageLabel: string }>> = {
  sideworkers: { page: "sideworkers", pageLabel: "Sideworker settings" },
  scouts: { page: "scouts", pageLabel: "Scout settings" },
  inboxes: { page: "inboxes", pageLabel: "Inboxes" },
  preview: { page: "previews", pageLabel: "Preview settings" },
  httpChannels: { page: "channels", pageLabel: "Channels" },
};

type Notify = (text: string, warning?: boolean) => void;

/** Saves a workspace's features and preview settings together (one endpoint): what the form changed, the rest as saved. */
async function saveFeatures(house: WorkspaceView, next: { features?: WorkspaceFeatures; preview?: PreviewSettings }, refresh: () => Promise<void>, notify: Notify, done: string) {
  // Over the switches and links as this page showed them: a change made since is refused, in words.
  const warning = await written(api.setWorkspaceFeatures(house.name, { features: next.features ?? houseFeatures(house), preview: next.preview ?? previewSettings(house) }, house.parts?.features));
  await refresh();
  notify(warning ?? done, warning !== undefined);
}

/**
 * The workspace's switches as saved: Household's own (each as set, else its default), and every other the view gives
 * (the plugins' on, as the daemon read them) or the list names (its default where the view has none).
 */
function switchesOf(house: WorkspaceView, known: FeatureView[] | undefined): WorkspaceFeatures {
  const out: WorkspaceFeatures = { ...house.features, ...houseFeatures(house) };
  for (const feature of known ?? []) if (!Object.hasOwn(out, feature.name)) out[feature.name] = feature.default;
  return out;
}

/**
 * A workspace's features, each on or off: those `GET /api/features` lists (Household's own and the plugins' on), each with
 * what it does; one that is on (as saved) leads to its own page, where it has one. `known`: the list, already loaded.
 */
export function WorkspaceFeatureSettings({ house, refresh, notify, known }: { house: WorkspaceView; refresh: () => Promise<void>; notify: Notify; known?: FeatureView[] }) {
  const saved = switchesOf(house, known);
  const [features, setFeatures] = useState(saved);
  const [listed, setListed] = useState<FeatureView[] | undefined>(known);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  useEffect(() => {
    if (known) return;
    let live = true;
    api.features().then((list) => { if (live) setListed(list); }, (failure: Error) => { if (live) setError(failure.message); });
    return () => { live = false; };
  }, [known]);
  // A switch Household keeps reading while the plugin that brings it is off says so (`off`): it stays yours to set.
  const FEATURES = (listed ?? []).map((feature) => ({ value: feature.name, label: feature.label, description: feature.off ? `${feature.description} (${feature.off}.)` : feature.description, ...PAGES[feature.name] }));
  const changed = JSON.stringify(features) !== JSON.stringify(saved);
  const running = house.pets.filter((pet) => pet.state === "running" || pet.state === "restarting").length;
  // A plugin's switch that gates its tools changes bots' instructions only if the plugin adds to them: then no restart
  // is promised. One Household keeps reading (HTTP previews) gates no tools: it changes what bots are told, as
  // Household's own do, while its plugin is on; with its plugin off it changes nothing for them until it is on again.
  const plugins = new Set((listed ?? []).filter((feature) => feature.plugin && !feature.kept).map((feature) => feature.name));
  const waiting = new Set((listed ?? []).filter((feature) => feature.kept && feature.off).map((feature) => feature.name));
  const toggled = Object.keys(features).filter((name) => features[name] !== saved[name]);
  const waitingOnly = toggled.length > 0 && toggled.every((name) => waiting.has(name));
  const pluginsOnly = !waitingOnly && toggled.length > 0 && toggled.every((name) => plugins.has(name) || waiting.has(name));
  const save = async () => {
    setBusy(true); setError(undefined);
    try { await saveFeatures(house, { features }, refresh, notify, running > 0 && !pluginsOnly && !waitingOnly ? "Workspace features saved: its bots restart once each is idle" : "Workspace features saved"); }
    catch (failure) { setError((failure as Error).message); }
    finally { setBusy(false); }
  };
  return (
    <Section width="narrow" title="Features" hint="Bots are told which ones are on. One that is off leaves the sidebar.">
      {/* Their instructions change with them: a running bot restarts to get them, never mid-turn. */}
      <p className="hint" role={changed && running > 0 ? "alert" : undefined}>
        {waitingOnly
          ? <>Its plugin is off: the switch is saved, and applies once the plugin is on again. Nothing changes for the bots now.</>
          : pluginsOnly
          ? <>A plugin's tools come and go at once. This workspace's running bots{running > 0 ? ` (${running})` : ""} restart, each once it is next idle, only if the plugin adds to their instructions.</>
          : <>Saving a change restarts this workspace's running bots{running > 0 ? ` (${running})` : ""}, each once it is next idle (within 10 minutes), so they are told. Messages still reach them meanwhile; they show as restarting.</>}
      </p>
      <form className="stack gap-5" onSubmit={event => { event.preventDefault(); if (!busy) void save(); }}>
        <SwitchList
          label="Features"
          options={FEATURES.map(({ value, label, description, page, pageLabel }) => ({
            value, label,
            description: saved[value] && page
              ? <>{description}<span className="switch-more"><Link href={workspacePath(house.name, page)} className="text-link">{pageLabel}</Link></span></>
              : description,
          }))}
          on={FEATURES.filter(({ value }) => features[value]).map(({ value }) => value)}
          onToggle={value => setFeatures({ ...features, [value]: !features[value] })}
          disabled={busy}
        />
        {error && <p className="error" role="alert">{error}</p>}
        <Cluster gap={4} justify="end">
          <button type="submit" className="btn primary" disabled={busy || !changed}>{busy ? "Saving…" : "Save"}</button>
        </Cluster>
      </form>
    </Section>
  );
}

const LOOPBACK = ["127.0.0.1", "::1", "localhost"];
/** Preview links only this computer opens: the default, and what "This computer only" sets. */
const isLocal = (preview: PreviewSettings) => LOOPBACK.includes(preview.bindAddress) && LOOPBACK.includes(preview.publicHost);

/**
 * Who can open a workspace's preview links: this computer only, or an address the owner gives (the interface to listen
 * on, the host the links name). A field's own problem shows under it.
 */
export function PreviewReachSettings({ house, refresh, notify }: { house: WorkspaceView; refresh: () => Promise<void>; notify: Notify }) {
  const [preview, setPreview] = useState(previewSettings(house));
  const [custom, setCustom] = useState(!isLocal(previewSettings(house)));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<keyof PreviewSettings, string>>>({});
  const changed = JSON.stringify(preview) !== JSON.stringify(previewSettings(house));
  const save = async () => {
    const parsed = houseFeatureSettingsSchema.safeParse({ features: houseFeatures(house), preview });
    if (!parsed.success) {
      const issues = parsed.error.issues;
      const field = (name: keyof PreviewSettings) => issues.find(issue => issue.path.at(-1) === name)?.message;
      setFieldErrors({ bindAddress: field("bindAddress"), publicHost: field("publicHost") });
      const rest = issues.filter(issue => !["bindAddress", "publicHost"].includes(String(issue.path.at(-1))));
      return setError(rest.length ? rest.map(issue => issue.message).join("; ") : undefined);
    }
    setBusy(true); setError(undefined); setFieldErrors({});
    try { await saveFeatures(house, { preview: parsed.data.preview }, refresh, notify, "Preview settings saved"); }
    catch (failure) { setError((failure as Error).message); }
    finally { setBusy(false); }
  };
  const reach = (value: string) => {
    setCustom(value === "custom");
    if (value === "local") setPreview(DEFAULT_PREVIEW_SETTINGS);
  };
  return (
    <Section width="narrow" title="Who can open the links" hint="A change closes the links open now.">
      <form className="stack gap-5" onSubmit={event => { event.preventDefault(); if (!busy) void save(); }}>
        <ChoiceList
          label="Reach"
          value={custom ? "custom" : "local"}
          onChange={reach}
          options={[
            { value: "local", label: "This computer only", description: "Links on 127.0.0.1." },
            { value: "custom", label: "Another address", description: "Your network or a public host. Household opens no firewall or tunnel for it." },
          ]}
        />
        {custom && (
          <FormGrid>
            <TextField label="Listen on" mono value={preview.bindAddress} onChange={bindAddress => setPreview({ ...preview, bindAddress })} placeholder="0.0.0.0" hint="An IP address of this machine." error={fieldErrors.bindAddress} />
            <TextField label="Links use" mono value={preview.publicHost} onChange={publicHost => setPreview({ ...preview, publicHost })} placeholder="mac-mini.local" hint="The host people open, no scheme or port." error={fieldErrors.publicHost} />
          </FormGrid>
        )}
        {error && <p className="error" role="alert">{error}</p>}
        <Cluster gap={4} justify="end">
          <span className="hint grow">Links have no login: whoever reaches one sees the app.</span>
          <button type="submit" className="btn primary" disabled={busy || !changed}>{busy ? "Saving…" : "Save"}</button>
        </Cluster>
      </form>
    </Section>
  );
}

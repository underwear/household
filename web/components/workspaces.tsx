import { useCallback, useEffect, useState } from "react";
import { api, type ChannelView, type KeptVmView, type WorkspaceView, type PlatformView } from "../api";
import { workspacePath } from "../router";
import { Dialog, useDialog } from "./dialog";
import { TextField } from "./fields";
import { Cell, Chip, Cluster, List, ListRow, Page, Section, Stack } from "./layout";
import { PlatformIcon } from "./icon";
import { ownBots, petState } from "./bot-state";
import { Link } from "./link";
import { written } from "./section";
import { DeleteWithFilesDialog } from "./delete-dialog";

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

/** A channel in a word or two: its own name if it has one, then its kind's label. */
export const channelLabel = (channel: ChannelView) => (channel.ownName ? `${channel.name} · ${channel.label}` : channel.label);

/** Every host the workspace reaches, saying how many come with its bots' harnesses. */
function allowSummary(house: WorkspaceView): string {
  const byAgent = house.allow.filter((entry) => entry.byAgent).length;
  return plural(house.allow.length, "host") + (byAgent ? ` (${byAgent} by harness)` : "");
}

/** Household · Workspaces: every workspace, with its bots, allowlist and channels at a glance. */
export function WorkspacesPage({ houses, platforms, onNewWorkspace }: { houses: WorkspaceView[]; platforms: PlatformView[]; onNewWorkspace: () => void }) {
  return (
    <Page
      title="Workspaces"
      actions={
        <Cluster gap={2}>
          <Link href="/setup" className="btn primary">
            Guided setup
          </Link>
          <button className="btn" onClick={onNewWorkspace}>
            + New workspace
          </button>
        </Cluster>
      }
    >
      <WorkspacesTable houses={houses} platforms={platforms} />
      <KeptVms />
    </Page>
  );
}

/** What a kept VM's row says of its state: as it runs, or how its deletion goes. */
export function keptVmState(vm: KeptVmView): string {
  if (vm.deletion?.state === "pending") return "Being deleted";
  if (vm.deletion?.state === "failed") return `Deletion failed${vm.deletion.note ? `: ${vm.deletion.note}` : ""}; tried again on each reload`;
  if (vm.deletion?.state === "skipped") return `Not deleted${vm.deletion.note ? `: ${vm.deletion.note}` : ""}; nothing was removed`;
  if (vm.deletion?.state === "needs-owner") return `Removal not confirmed${vm.deletion.note ? `: ${vm.deletion.note}` : ""}; nothing was deleted`;
  if (vm.deletion?.state === "disk-kept") return vm.deletion.note ?? "Its VM was deleted; its Docker disk is kept";
  return vm.state;
}

/** What confirming a removal Household could not tell went through deletes: its VM, and for a bot's removal, its files too. */
export function retryBody(vm: KeptVmView): string {
  const files = vm.deletion?.files;
  return `Household cannot tell whether this removal went through. Deleting removes the VM it was asked for, and its Docker disk, for good${files ? `, with the bot's memory, scheduled tasks and queued messages; its home folder is ${files === "keep" ? "archived" : "deleted"}` : ""}; a bot of that name now gets a new VM.`;
}

/**
 * The VMs of bots taken out of household.yaml by hand: stopped, each with its Docker disk, until the owner deletes it
 * here (the VM listed, never a bot of the config) or puts the bot back under its name; and those being deleted, with
 * how that goes. Nothing shows while there are none.
 */
export function KeptVms() {
  const dialog = useDialog();
  const [kept, setKept] = useState<KeptVmView[]>([]);
  const [error, setError] = useState<string>();
  /** A bot whose kept VM is listed, being deleted whole (with the choice for its files). */
  const [deletingBot, setDeletingBot] = useState<KeptVmView>();
  const load = useCallback(async () => {
    try { setKept(await api.keptVms()); setError(undefined); } catch (e) { setError((e as Error).message); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  if (kept.length === 0 && !error) return null;
  const act = async (vm: KeptVmView, action: "delete" | "retry" | "forget" = "delete") => {
    try {
      const warning = await written(api.deleteKeptVm(vm.house, vm.pet, vm.vm!, action));
      await load();
      if (warning) setError(warning);
    } catch (e) { await load(); setError((e as Error).message); }
  };
  const remove = (vm: KeptVmView) => dialog.open({
    title: `Delete the VM of ${vm.pet}?`,
    body: "Its VM and Docker disk go for good. Its home folder, memory and scheduled tasks stay (Delete bot deletes them too).",
    confirmLabel: "Delete VM",
    danger: true,
    onConfirm: () => act(vm),
  });
  const action = (vm: KeptVmView) => {
    if (!vm.vm) return undefined;
    if (vm.deletion?.state === "pending") return undefined;
    if (vm.deletion?.state === "failed") return <button type="button" className="btn small" onClick={() => void act(vm, "retry")}>Retry</button>;
    if (vm.deletion?.state === "skipped" || vm.deletion?.state === "disk-kept") return <button type="button" className="btn small" onClick={() => void act(vm, "forget")}>Forget</button>;
    if (vm.deletion?.state === "needs-owner") return (
      <>
        <button type="button" className="btn small danger" onClick={() => dialog.open({ title: vm.deletion?.files ? `Delete the bot ${vm.pet}?` : `Delete the VM of ${vm.pet}?`, body: retryBody(vm), confirmLabel: vm.deletion?.files ? "Delete bot" : "Delete VM", danger: true, onConfirm: () => act(vm, "retry") })}>Retry…</button>
        <button type="button" className="btn small" onClick={() => void act(vm, "forget")}>Forget</button>
      </>
    );
    return (
      <>
        <button type="button" className="btn small danger" onClick={() => remove(vm)}>Delete VM…</button>
        <button type="button" className="btn small danger" onClick={() => setDeletingBot(vm)}>Delete bot…</button>
      </>
    );
  };
  return (
    <Section title="Kept VMs" hint="Bots taken out of household.yaml by hand. Each VM is stopped and keeps its Docker disk, and the bot its files and memory: delete the VM, delete the whole bot, or add the bot back under the same name to run it again.">
      {error && <p className="error" role="alert">{error}</p>}
      <List columns="minmax(0, 1fr) minmax(0, 1fr) auto" head={["Bot", "State", ""]}>
        {kept.map((vm) => (
          <ListRow key={`${vm.house}/${vm.pet}/${vm.vm ?? ""}`} actions={action(vm)}>
            <Cell mono><span className="ellipsis">{vm.house}/{vm.pet}</span></Cell>
            <Cell label="State"><span className="ellipsis" title={keptVmState(vm)}>{keptVmState(vm)}</span></Cell>
          </ListRow>
        ))}
      </List>
      {dialog.element}
      {deletingBot && <DeleteWithFilesDialog
        title={`Delete the bot ${deletingBot.pet}?`}
        body="Its VM and Docker disk are deleted, and so are its memory, scheduled tasks, queued messages and pending approvals, so a bot added later under its name starts empty."
        confirmLabel="Delete bot"
        onClose={() => setDeletingBot(undefined)}
        onConfirm={async (files) => {
          const warning = await written(api.removeBot(deletingBot.house, deletingBot.pet, files));
          await load();
          if (warning) setError(warning);
        }}
      />}
    </Section>
  );
}

export function WorkspacesTable({ houses, platforms }: { houses: WorkspaceView[]; platforms: PlatformView[] }) {
  return (
    <List columns="minmax(0, 1fr) auto minmax(0, 1fr) auto" head={["Workspace", "Allowlist", "Channels", ""]} empty="No workspaces yet.">
      {houses.map((house) => (
        <ListRow
          key={house.name}
          actions={
            <Link href={workspacePath(house.name)} className="btn small">
              Open
            </Link>
          }
        >
          <Cell>
            <Stack gap={2}>
              <span className="strong ellipsis">{house.name}</span>
              {ownBots(house.pets).length === 0 ? (
                <span className="hint">no bots</span>
              ) : (
                <Cluster gap={2}>
                {ownBots(house.pets).map((pet) => {
                  const state = petState(pet.state);
                  return (
                    <Chip key={pet.name} title={`${pet.display} · ${state.label}`} lead={<span className={`dot ${state.tone}`} aria-label={state.label} />}>
                      {pet.display}
                    </Chip>
                  );
                  })}
                </Cluster>
              )}
            </Stack>
          </Cell>
          <Cell label="Allowlist">{allowSummary(house)}</Cell>
          <Cell label="Channels">
            {house.channels.length === 0 ? (
              <span className="hint">no channels</span>
            ) : (
              <Cluster gap={2}>
                {house.channels.map((channel) => (
                  <Chip key={channel.chat} title={channelLabel(channel)} lead={<PlatformIcon platforms={platforms} platform={channel.platform} small />}>
                    {channelLabel(channel)}
                  </Chip>
                ))}
              </Cluster>
            )}
          </Cell>
        </ListRow>
      ))}
    </List>
  );
}

/** Asks for a name and creates the workspace (as `workspace create`); the daemon's error, if any, shows in the dialog. */
export function NewWorkspaceDialog({ onClose, onCreated }: { onClose: () => void; onCreated: (name: string, warning?: string) => Promise<void> }) {
  const [name, setName] = useState("");
  return (
    <Dialog
      onClose={onClose}
      spec={{
        title: "New workspace",
        body: "Its own bots, channels and network access.",
        confirmLabel: "Create workspace",
        onConfirm: async () => {
          const created = name.trim();
          await onCreated(created, await written(api.createWorkspace(created)));
        },
        children: (
          <TextField
            label="Name"
            hint="Lowercase letters, digits and dashes."
            mono
            value={name}
            onChange={setName}
            placeholder="lab"
          />
        ),
      }}
    />
  );
}

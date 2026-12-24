import { useState } from "react";
import { canBeHome, joining } from "../../src/core/channels";
import { api, outOfDate, OUT_OF_DATE, type ChannelKindView, type ChannelView, type WorkspaceView, type BotView, type PlatformView } from "../api";
import { SelectField, type SelectOption } from "./fields";
import { written } from "./section";
import { channelLabel } from "./workspaces";
import { PlatformIcon } from "./icon";
import { Cell, List, ListRow, Section } from "./layout";
import { Link } from "./link";
import { workspacePath } from "../router";

/**
 * Where a channel's bots and default go when `bot` joins or leaves it (core's `joining`); one that leaves as the
 * default hands it to the first left (none when one or none are left: one bot is the default by being alone).
 */
export function placing(channel: Pick<ChannelView, "pets" | "default">, pet: string, join: boolean): { pets: string[]; default: string | null } {
  if (join) {
    const joined = joining(channel, pet);
    return { pets: joined.pets, default: joined.default ?? null };
  }
  const pets = channel.pets.filter((name) => name !== pet);
  const first = channel.default === pet ? (pets[0] ?? null) : channel.default;
  return { pets, default: pets.length > 1 ? first : null };
}

/**
 * Where a bot's home may be (`home`): the default (named as it resolves now, when it does), each two-way channel it is
 * in (by chat: two of one chat are one home), and the web chat. A home set that is none of these any more (its channel
 * gone, the bot taken out of it) is `dangling`: shown, not offered.
 */
export function homeChoices(house: Pick<WorkspaceView, "channels">, pet: Pick<BotView, "name" | "home" | "homePlace">, kinds: readonly Pick<ChannelKindView, "kind" | "oneWay" | "builtin">[]): { options: SelectOption[]; value: string; dangling?: string } {
  const byKind = new Map(kinds.map((kind) => [kind.kind as string, kind]));
  // One this Household cannot read shows no chat: never a home to pick.
  const chats = house.channels.filter((channel) => !channel.unavailable && canBeHome(byKind, channel, pet.name)).filter((channel, at, all) => all.findIndex((each) => each.chat === channel.chat) === at);
  const resolved = pet.homePlace?.default ? pet.homePlace.name : undefined;
  const options: SelectOption[] = [
    { value: "", label: resolved ? `Default: ${resolved}` : "Default" },
    ...chats.map((channel) => ({ value: channel.chat, label: channelLabel(channel) })),
    { value: "web", label: "Web chat" },
  ];
  const value = pet.home ?? "";
  if (value === "" || options.some((option) => option.value === value)) return { options, value };
  return { options: [...options, { value, label: `${value} (not available)`, disabled: true }], value, dangling: value };
}

/** A home chosen (`homeChoices`): `PATCH … { home }`, null for the default. */
export const saveHome = (house: string, pet: string, value: string) => api.updateBot(house, pet, { home: value === "" ? null : value });

/**
 * Where Household's notices for the bot go when they belong to no conversation (its home), through `PATCH home`; one
 * set that cannot be any more is a warning.
 */
export function HomeSelect({ house, pet, kinds, refresh, notify }: { house: WorkspaceView; pet: BotView; kinds: readonly ChannelKindView[]; refresh: () => Promise<void>; notify: (text: string, warning?: boolean) => void }) {
  const [busy, setBusy] = useState(false);
  const { options, value, dangling } = homeChoices(house, pet, kinds);
  const choose = async (next: string) => {
    setBusy(true);
    try {
      const warning = await written(saveHome(house.name, pet.name, next));
      notify(warning ?? `${pet.title}'s notices go to ${options.find((option) => option.value === next)?.label ?? next}`, warning !== undefined);
    } catch (e) {
      notify(outOfDate(e) ? OUT_OF_DATE : (e as Error).message, true);
    } finally {
      await refresh();
      setBusy(false);
    }
  };
  return (
    <Section title="Household's notices" hint="Notices and approvals that belong to no conversation go here: bot-to-bot messages, restarts, scheduled tasks. Ones from a conversation stay in it.">
      <fieldset className="home-select" disabled={busy}>
        <SelectField label="Household's notices go to" value={value} onChange={(next) => void choose(next)} options={options} />
      </fieldset>
      {dangling && (
        <p className="hint danger" role="status">
          Its home is set to chat {dangling}, which is not a two-way channel {pet.title} is in any more: notices go {pet.homePlace ? `to ${pet.homePlace.name}` : "where they would with none set"} until you choose another.
        </p>
      )}
    </Section>
  );
}

/**
 * A bot's channels: every channel of its workspace, with whether the bot is in it (a switch) and, where it shares it,
 * whether it gets what is addressed to no bot (its default). The channel's own settings stay on the workspace's
 * Channels page.
 */
export function BotChannels({ house, pet, platforms, kinds = [], refresh, notify }: { house: WorkspaceView; pet: BotView; platforms: PlatformView[]; kinds?: readonly ChannelKindView[]; refresh: () => Promise<void>; notify: (text: string, warning?: boolean) => void }) {
  const [busy, setBusy] = useState<string>();
  const titles = new Map(house.pets.map((each) => [each.name, each]));
  const place = async (channel: ChannelView, pets: string[], first: string | null, done: string) => {
    setBusy(channel.id);
    try {
      const configured = pets.filter(name => !house.pets.find(pet => pet.name === name)?.sideworker);
      const warning = await written(api.placeBots(house.name, channel.id, configured, first));
      notify(warning ?? done, warning !== undefined);
    } catch (e) {
      notify(outOfDate(e) ? OUT_OF_DATE : (e as Error).message, true);
    } finally {
      await refresh();
      setBusy(undefined);
    }
  };
  return (
    <>
    <Section
      hint={
        <>
          Where {pet.title} answers. The default bot gets unaddressed messages. Bots and owners: the workspace's{" "}
          <Link href={workspacePath(house.name, "channels")} className="text-link">
            Channels
          </Link>{" "}
          page.
        </>
      }
    >
      <List columns="minmax(0, 1fr) auto" empty={<>No channels in {house.name} yet: add one on the workspace's <Link href={workspacePath(house.name, "channels")} className="text-link">Channels</Link> page.</>}>
        {house.channels.map((channel) => {
          const inside = channel.pets.includes(pet.name);
          const others = channel.pets.filter((name) => name !== pet.name);
          const isDefault = inside && others.length > 0 && channel.default === pet.name;
          const label = channelLabel(channel);
          // One of a kind this Household doesn't have is shown as the config has it, read-only.
          const readOnly = channel.unavailable === "kind" || channel.unavailable === "plugin";
          return (
            <ListRow
              key={channel.id}
              actions={
                <>
                  {inside && others.length > 0 &&
                    (isDefault ? (
                      <span className="tag" title="Gets unaddressed messages">
                        default
                      </span>
                    ) : (
                      <button type="button" className="text-btn plain" disabled={busy !== undefined || readOnly} onClick={() => void place(channel, channel.pets, pet.name, `${pet.title} is the default in ${label}`)}>
                        Make default
                      </button>
                    ))}
                  <button
                    type="button"
                    role="switch"
                    aria-checked={inside}
                    aria-label={`${pet.title} in ${label}`}
                    className="switch"
                    disabled={busy !== undefined || readOnly}
                    onClick={() => {
                      const next = placing(channel, pet.name, !inside);
                      void place(channel, next.pets, next.default, inside ? `${pet.title} left ${label}` : `${pet.title} joined ${label}`);
                    }}
                  >
                    <span className="switch-knob" />
                  </button>
                </>
              }
            >
              <Cell>
                <PlatformIcon platforms={platforms} platform={channel.platform} />
                <span className="cell-lines">
                  <span className="strong ellipsis">{label}</span>
                  <span className="channel-company">
                    {others.length === 0 ? (
                      <span className="faint">{inside ? "Only this bot" : "No bots yet"}</span>
                    ) : (
                      <>
                        <span className="faint">{inside ? "With" : "Has"}</span>
                        {others.map((name) => {
                          const other = titles.get(name);
                          return (
                            <span key={name} className="chip small">
                              <span aria-hidden>{other?.emoji ?? "🤖"}</span>
                              <span className="ellipsis">{other?.title ?? name}</span>
                              {channel.default === name && others.length + (inside ? 1 : 0) > 1 && <span className="chip-note">default</span>}
                            </span>
                          );
                        })}
                      </>
                    )}
                  </span>
                  {channel.problem && <span className="error">{channel.problem}</span>}
                </span>
              </Cell>
            </ListRow>
          );
        })}
      </List>
    </Section>
    <HomeSelect house={house} pet={pet} kinds={kinds} refresh={refresh} notify={notify} />
    </>
  );
}

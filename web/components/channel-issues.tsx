import { UNKNOWN_FIELD } from "../../src/core/workspace-problems";
import type { ChannelView } from "../api";

/**
 * What the channel's kind refuses of its field `key` as the config has it (`ChannelView.issues`), to show beside the
 * field: its value is never shown, the field starts empty. Undefined when nothing is wrong with it.
 */
export const issueText = (channel: ChannelView | undefined, key: string): string | undefined => {
  const said = channel?.issues?.filter((each) => each.field === key).map((each) => each.message) ?? [];
  const text = [...new Set(said)].join("; ");
  return text ? `${text[0]!.toUpperCase()}${text.slice(1)}.` : undefined;
};

/** The same for the chat of a channel being edited: it names the channel, so it is never changed here. */
export const chatIssue = (channel: ChannelView | undefined, key: string): string | undefined => {
  const said = issueText(channel, key);
  return said && `${said} It names the channel, so it can't be changed here: remove the channel and add it again.`;
};

/**
 * What the channel's kind refuses that no field of the form shows (`shown`: the keys it renders): of the channel as a
 * whole, or of a setting the form has no field for (a switch, its kind), above the form. A field its kind doesn't have
 * is the file's to lose; anything else is said as the kind says it. Nothing when there is none.
 */
export function ChannelIssues({ channel, shown }: { channel: ChannelView | undefined; shown: readonly string[] }) {
  const said = [...new Set((channel?.issues ?? []).filter((each) => each.field === null || !shown.includes(each.field)).map(({ field, message }) =>
    field === null && message === UNKNOWN_FIELD ? `This channel has ${message}: remove it in household.yaml.` : `${field === null ? "" : `${field}: `}${message}.`))];
  if (said.length === 0) return null;
  return <>{said.map((line) => <p key={line} className="error" role="alert">{line[0]!.toUpperCase()}{line.slice(1)}</p>)}</>;
}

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

/** What the channel's kind refuses of it as a whole (a field it doesn't have), above its form; nothing when none. */
export function ChannelIssues({ channel }: { channel: ChannelView | undefined }) {
  const said = [...new Set(channel?.issues?.filter((each) => each.field === null).map((each) => each.message) ?? [])];
  if (said.length === 0) return null;
  return <p className="error" role="alert">This channel has {said.join("; ")}: remove it in household.yaml.</p>;
}

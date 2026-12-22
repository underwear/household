import { petTitle, type Pet } from "./household";

/** What stopping a bot's turn came to: interrupted, nothing to stop, could not, or held (why: its workspace is paused). */
export type StopOutcome = { status: "stopped" | "idle" | "failed" } | { status: "fenced"; reason: string };

/** One run of a chat command: the bot it is for, and what Household does for it where the command was typed. */
export interface ChatCommandCall {
  readonly house: string;
  /** The bot the command is for, as it is now. */
  readonly pet: Pet;
  /** Household's notice where the command was typed, about it. Never throws. */
  readonly say: (text: string) => Promise<void>;
  /** Stops the bot's turn; its live message, or a notice, tells the rest. */
  readonly stop: () => Promise<StopOutcome>;
}

/**
 * A command a person types into a chat (`/name`, alone): Household runs it, and the bot never gets the message. Only
 * the owner's runs, in the bot's own place (its thread, its private chat, General of a channel that forwards it), never
 * an edit, a forward, a relayed message or one with files. Each message runs it once: a channel's replay of it runs
 * nothing (the chat keeps its ref in no journal). In a shared conversation whose controls are its default bot's
 * (`Channel.stopDefaultPet`), it is for that bot.
 *
 * `/secret` is no such command: the secret guard reads it before anything is kept, in any place, from anyone, edited
 * or not, and withholds its text (`app/secret-requests.ts`).
 */
export interface ChatCommand {
  /** Its name, as typed after the `/` (any case). */
  readonly name: string;
  /** Where it works: the bot's own place. */
  readonly where: "own-place";
  /** Who may run it: the owner. */
  readonly trust: "owner";
  /** What anyone else who types it is told. */
  readonly refused: string;
  run(call: ChatCommandCall): Promise<void>;
}

/** A name a command can have: a word, lowercase. */
const NAME = /^[a-z][a-z0-9_]*$/;
/** Names that are not commands of this kind (`ChatCommand`). */
const RESERVED = new Set(["secret"]);

/** The chat commands Household knows, by name. Built once by the daemon and handed to the chat. */
export class ChatCommands {
  private readonly byName = new Map<string, ChatCommand>();

  constructor(commands: Iterable<ChatCommand> = []) {
    for (const command of commands) this.add(command);
  }

  add(command: ChatCommand): void {
    if (!NAME.test(command.name) || RESERVED.has(command.name)) throw new Error(`"${command.name}" cannot be a chat command's name`);
    if (this.byName.has(command.name)) throw new Error(`chat command /${command.name} is registered already`);
    this.byName.set(command.name, command);
  }

  /** The command `text` is (`/name`, alone, any case, spaces around it), if any. The channel takes off the bot's own name (`/stop@its_bot`); one for another bot keeps it, so it is none. */
  find(text: string): ChatCommand | undefined {
    const typed = /^\/(\w+)$/.exec(text.trim());
    return typed ? this.byName.get(typed[1]!.toLowerCase()) : undefined;
  }
}

/** `/stop`: stops the bot's turn. */
export const STOP_COMMAND: ChatCommand = {
  name: "stop",
  where: "own-place",
  trust: "owner",
  refused: "Only the owner can stop it",
  async run({ pet, say, stop }) {
    const stopped = await stop();
    if (stopped.status === "idle") await say(`${petTitle(pet)} is not doing anything right now`);
    else if (stopped.status === "fenced") await say(stopped.reason);
  },
};

/** Household's own chat commands, in a new registry (plugins add theirs to it). */
export const coreChatCommands = (): ChatCommands => new ChatCommands([STOP_COMMAND]);

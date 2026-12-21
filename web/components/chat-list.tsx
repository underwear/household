import type { BotView, ChatAgentsView } from "../api";
import { chatPath } from "../router";
import { petState } from "./bot-state";
import { Link } from "./link";

export type ChatAgent = ChatAgentsView["agents"][number];

/** The mark of an agent named `name`: its own (the chat's list says it, a scout run's its scout's), else its page's, else the default. */
export function agentEmoji(name: string, agents: readonly Pick<ChatAgent, "name" | "emoji">[], pets: readonly Pick<BotView, "name" | "emoji">[]): string {
  return agents.find((agent) => agent.name === name)?.emoji ?? pets.find((pet) => pet.name === name)?.emoji ?? "🤖";
}

/** How an agent is doing, in a word and a colour: its VM's state, or a scout run's (going, or ended: read-only). */
export function agentState(agent: ChatAgent, pets: readonly Pick<BotView, "name" | "state" | "enabled">[]): { tone: "idle" | "busy" | "danger" | "off"; label: string } {
  if (agent.ended) return { tone: "off", label: "Finished · read-only" };
  const pet = pets.find((each) => each.name === agent.name);
  if (pet) return petState(pet.enabled === false ? "disabled" : pet.state);
  return agent.role === "scout" ? { tone: "busy", label: "Running" } : { tone: "off", label: "Not started" };
}

/**
 * The agents as the list shows them: each bot, then its helpers (its sideworkers and scout runs, going then ended)
 * indented under it; helpers whose bot is not listed last, not indented.
 */
export function chatListOrder(agents: readonly ChatAgent[]): { agent: ChatAgent; helper: boolean }[] {
  const bots = agents.filter((agent) => agent.role === "bot");
  const helpersOf = (name: string) => agents.filter((agent) => agent.role !== "bot" && agent.parent === name).sort((a, b) => Number(!!a.ended) - Number(!!b.ended));
  const placed = bots.flatMap((bot) => [{ agent: bot, helper: false }, ...helpersOf(bot.name).map((agent) => ({ agent, helper: true }))]);
  const orphans = agents.filter((agent) => agent.role !== "bot" && !bots.some((bot) => bot.name === agent.parent));
  return [...placed, ...orphans.map((agent) => ({ agent, helper: false }))];
}

/** The workspace's bots in the web chat, each a link to its conversation, with its emoji, title and state. */
export function ChatList({ house, agents, pets, current }: { house: string; agents: readonly ChatAgent[]; pets: readonly BotView[]; current?: string }) {
  return (
    <nav className="chat-list" aria-label="Bots to talk to">
      <ul>
        {chatListOrder(agents).map(({ agent, helper }) => {
          const state = agentState(agent, pets);
          const here = agent.name === current;
          return (
            <li key={agent.name}>
              <Link href={chatPath(house, agent.name)} current={here} className={`chat-agent${helper ? " helper" : ""}${here ? " current" : ""}${agent.ended ? " ended" : ""}`}>
                <span className="chat-agent-emoji" aria-hidden>{agentEmoji(agent.name, agents, pets)}</span>
                <span className="cell-lines">
                  <span className="ellipsis strong">{agent.title}</span>
                  <span className="chat-agent-state">
                    <span className={`dot ${state.tone}`} />
                    {agent.role === "bot" ? state.label : `${agent.role === "scout" ? "Scout run" : "Sideworker"} · ${state.label}`}
                  </span>
                </span>
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

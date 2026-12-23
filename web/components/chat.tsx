import { useEffect, useRef, useState } from "react";
import { api, type WorkspaceView } from "../api";
import { pageMarkdownRenderer, type MarkdownRenderer } from "../markdown-renderer";
import { workspacePath } from "../router";
import { agentEmoji, ChatList, type ChatAgent } from "./chat-list";
import { ChatThread } from "./chat-thread";
import { followAgents, PAGE_CLOCK, useFollowedStates } from "./chat-poll";
import { Page } from "./layout";
import { Link } from "./link";

/** No read of the bots' states (a page given none to call). */
const NOTHING = async () => {};

/**
 * Which conversation a thread is: the agent's name and its incarnation. A bot made again under the name is another
 * thread, with its own session and history, never its predecessor's under the new title.
 */
export const threadKey = (agent: Pick<ChatAgent, "name" | "incarnation">) => `${agent.name}\u0000${agent.incarnation ?? ""}`;

/**
 * A workspace's web chat (its Chat page): its bots, their helpers and ended scout runs on one side, the conversation
 * of the one open (`bot`) on the other; no messenger needed. One Markdown renderer serves the page (its worker and
 * budget), made when the page opens and disposed when it goes.
 */
export function ChatPage({ house, bot, notify, refresh }: { house: WorkspaceView; bot?: string; notify: (text: string, warning?: boolean) => void; refresh?: () => Promise<void> }) {
  const [agents, setAgents] = useState<ChatAgent[]>();
  // The bots' states it shows (a VM paused for a backup: what you write waits) stay current while it is open.
  useFollowedStates(refresh ?? NOTHING);
  const [problem, setProblem] = useState<string>();
  // The list stays current: read again every 12 s while the tab is visible, when another bot opens, and after a send
  // or a press (a scout run may have started or ended meanwhile).
  const follower = useRef<{ again(): void; shown(): void }>(undefined);
  useEffect(() => {
    let current = true;
    const following = followAgents(
      () => api.chatAgents(house.name).then(
        (view) => { if (current) { setAgents(view.agents); setProblem(undefined); } },
        (error: Error) => { if (current) setProblem(error.message); },
      ),
      PAGE_CLOCK,
      () => document.visibilityState === "visible",
    );
    follower.current = following;
    const visibility = () => following.shown();
    document.addEventListener("visibilitychange", visibility);
    return () => { current = false; following.stop(); follower.current = undefined; document.removeEventListener("visibilitychange", visibility); };
  }, [house.name]);
  // Another bot opened: read again (not when the page opens: the follower has just read).
  const opened = useRef(false);
  useEffect(() => {
    if (opened.current) follower.current?.again();
    opened.current = true;
  }, [bot]);
  const [renderer, setRenderer] = useState<MarkdownRenderer>();
  useEffect(() => {
    const made = pageMarkdownRenderer();
    setRenderer(made);
    return () => made.dispose();
  }, []);
  const agent = agents?.find((each) => each.name === bot);
  const emojiOf = (name: string) => agentEmoji(name, agents ?? [], house.pets);
  return (
    <Page title="Chat">
      {problem && <p className="error" role="alert">{problem}</p>}
      {agents?.length === 0 && (
        <p className="hint">
          No bots in {house.name} yet: add one on the <Link href={workspacePath(house.name, "bots")} className="text-link">Bots</Link> page, then talk to it here.
        </p>
      )}
      {agents && agents.length > 0 && (
        <div className={`chat-layout${bot ? " open" : ""}`}>
          <ChatList house={house.name} agents={agents} pets={house.pets} current={bot} />
          {bot === undefined && <p className="hint chat-pick">Choose a bot to talk to: no messenger needed.</p>}
          {bot !== undefined && !agent && <p className="hint chat-pick">{house.name} has no bot named {bot} in its chat.</p>}
          {agent && renderer && (
            <ChatThread
              key={threadKey(agent)}
              house={house.name}
              agent={agent}
              pet={house.pets.find((pet) => pet.name === agent.name)}
              emoji={emojiOf(agent.name)}
              emojiOf={emojiOf}
              renderer={renderer}
              notify={notify}
              onChanged={() => follower.current?.again()}
            />
          )}
        </div>
      )}
    </Page>
  );
}

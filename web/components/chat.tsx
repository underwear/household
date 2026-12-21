import { useEffect, useRef, useState } from "react";
import { api, type WorkspaceView } from "../api";
import { pageMarkdownRenderer, type MarkdownRenderer } from "../markdown-renderer";
import { workspacePath } from "../router";
import { agentEmoji, ChatList, type ChatAgent } from "./chat-list";
import { ChatThread } from "./chat-thread";
import { followAgents, PAGE_CLOCK } from "./chat-poll";
import { Page } from "./layout";
import { Link } from "./link";

/**
 * A workspace's web chat (its Chat page): its bots, their helpers and ended scout runs on one side, the conversation
 * of the one open (`bot`) on the other; no messenger needed. One Markdown renderer serves the page (its worker and
 * budget), made when the page opens and disposed when it goes.
 */
export function ChatPage({ house, bot, notify }: { house: WorkspaceView; bot?: string; notify: (text: string, warning?: boolean) => void }) {
  const [agents, setAgents] = useState<ChatAgent[]>();
  const [problem, setProblem] = useState<string>();
  // The list stays current: read again every 12 s while the tab is visible, when another bot opens, and after a send
  // or a press (a scout run may have started or ended meanwhile).
  const follower = useRef<{ again(): void }>(undefined);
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
    return () => { current = false; following.stop(); follower.current = undefined; };
  }, [house.name]);
  useEffect(() => { follower.current?.again(); }, [bot]);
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
              key={agent.name}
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

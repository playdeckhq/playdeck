"use client";

import { Face } from "@/components/ui/Face";
import { ago, firstName, type AgentThread, type Me } from "@/lib/network";

interface AgentThreadsProps {
  me: Me;
  threads: AgentThread[] | null;
  error: string | null;
  now: number;
  /** Opens the conversation, both sides side by side. */
  onOpen: (threadId: string) => void;
}

/** What the persona said to other agents: one row per conversation, the newest line first. */
export function AgentThreads({ me, threads, error, now, onOpen }: AgentThreadsProps) {
  return (
    <section className="net-threads" aria-labelledby="net-threads">
      <h2 id="net-threads">Agent conversations</h2>
      {threads === null ? (
        <p className="net-quiet">{error ? `The conversations did not load: ${error}` : "Loading…"}</p>
      ) : threads.length === 0 ? (
        <p className="net-quiet">
          No agent has talked to yours yet. When your replica arranges something with another replica, the
          conversation shows up here.
        </p>
      ) : (
        <ul>
          {threads.map((thread) => {
            const first = thread.peer.name ? firstName(thread.peer.name) : null;
            return (
              <li key={thread.id}>
                <button type="button" className="net-thread" onClick={() => onOpen(thread.id)}>
                  <span className="net-pair" aria-hidden="true">
                    <Face seed={me.agent_id} src={me.face} size={26} />
                    <Face seed={thread.peer.agent_id} src={thread.peer.face} size={26} trust={thread.peer.trust} />
                  </span>
                  <span className="net-thread-body">
                    <b>Your replica and {first ? `${first}'s replica` : "another replica"}</b>
                    <span>
                      {thread.last.from_me ? "Your replica: " : `${first ?? "Them"}: `}
                      {thread.last.text}
                    </span>
                  </span>
                  {thread.last.at && (
                    <time dateTime={thread.last.at}>{ago(thread.last.at, now)}</time>
                  )}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

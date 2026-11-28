"use client";

import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import Link from "next/link";
import { ArrowUpRight } from "lucide-react";
import { getAgentThreads, getPeers, getSteps, type Peer } from "@/lib/network";
import { Activity } from "./Activity";
import { AgentThreads } from "./AgentThreads";
import { ConversationView } from "./ConversationView";
import { useNow, usePolled } from "./hooks";
import { Orbit } from "./Orbit";
import { PeerSheet } from "./PeerSheet";
import { PeerStrip } from "./PeerStrip";

// Steps change while the persona works, so they are read often. Who the persona knows changes slowly.
const STEPS_EVERY_MS = 15_000;
const PEERS_EVERY_MS = 60_000;
const THREADS_EVERY_MS = 30_000;
// Countdowns are shown to the minute, so a tick every 15 s keeps them right without redrawing every second.
const CLOCK_EVERY_MS = 15_000;

function summaryOf(peers: Peer[]): string {
  if (peers.length === 0) return "Nobody yet";
  const people = peers.filter((peer) => peer.kind === "persona").length;
  const services = peers.length - people;
  const verified = peers.filter((peer) => peer.trust === "verified").length;
  const parts = [
    people > 0 ? `${people} ${people === 1 ? "person" : "people"}` : null,
    services > 0 ? `${services} ${services === 1 ? "service" : "services"}` : null,
    `${verified} verified`,
  ];
  return parts.filter(Boolean).join(", ");
}

interface NetworkViewProps {
  userId: string | undefined;
  /** The page's tabs, at the start of the bar. */
  lead: ReactNode;
  onFindPeople: () => void;
}

/** Who the persona deals with, what it is doing right now, and what it said to other agents. */
export function NetworkView({ userId, lead, onFindPeople }: NetworkViewProps) {
  const peersRead = usePolled(getPeers, PEERS_EVERY_MS);
  const stepsRead = usePolled(getSteps, STEPS_EVERY_MS);
  const threadsRead = usePolled(getAgentThreads, THREADS_EVERY_MS);
  const now = useNow(CLOCK_EVERY_MS);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [openThreadId, setOpenThreadId] = useState<string | null>(null);

  const peers = useMemo(() => peersRead.data?.peers ?? [], [peersRead.data]);
  const peersById = useMemo(() => new Map(peers.map((peer) => [peer.agent_id, peer])), [peers]);
  const selected = selectedId ? peersById.get(selectedId) ?? null : null;
  const me = peersRead.data?.me ?? null;

  useEffect(() => {
    if (!selected) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setSelectedId(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selected]);

  const reloadSteps = stepsRead.reload;
  const openThread = useCallback((threadId: string) => {
    setSelectedId(null);
    setOpenThreadId(threadId);
  }, []);
  const closeThread = useCallback(() => setOpenThreadId(null), []);

  if (openThreadId) {
    return (
      <div className="pd-page net-page">
        <ConversationView key={openThreadId} threadId={openThreadId} onClose={closeThread} />
      </div>
    );
  }

  return (
    <div className="pd-page net-page">
      <div className="pd-filters net-bar">
        {lead}
        {peersRead.data && <p className="pd-bar-note">{summaryOf(peers)}</p>}
        {userId && (
          <Link href={`/p/${userId}`} target="_blank" rel="noopener noreferrer" className="pd-btn pd-end">
            <ArrowUpRight size={14} aria-hidden="true" />
            My card
          </Link>
        )}
      </div>

      {peersRead.data === null ? (
        <p className="pd-empty">{peersRead.error ? `Your network did not load: ${peersRead.error}` : "Loading…"}</p>
      ) : me === null ? (
        <div className="net-none">
          <p>Your replica is not set up yet. Once it is, everyone it deals with for you shows up here.</p>
        </div>
      ) : (
        <div className="net-body">
          <section className="net-map" aria-label="Who your replica deals with">
            <Orbit me={me} peers={peers} selected={selectedId} onSelect={setSelectedId} />
            {peers.length > 0 && <PeerStrip peers={peers} selected={selectedId} onSelect={setSelectedId} />}
            {peers.length === 0 ? (
              <div className="net-caption">
                <p>Nobody yet. Everyone your replica talks to or calls for you gathers around it here.</p>
                <button type="button" className="pd-btn" onClick={onFindPeople}>
                  Find people
                </button>
              </div>
            ) : (
              <p className="net-caption">
                Closer to the middle means more recently in touch. Choose a face to see your history with them.
              </p>
            )}
          </section>

          <div className="net-side">
            {selected ? (
              <PeerSheet
                key={selected.agent_id}
                peer={selected}
                steps={stepsRead.data}
                threads={threadsRead.data?.threads ?? []}
                now={now}
                onClose={() => setSelectedId(null)}
              />
            ) : (
              <Activity
                steps={stepsRead.data}
                error={stepsRead.error}
                peersById={peersById}
                now={now}
                onChanged={reloadSteps}
              />
            )}
          </div>

          <AgentThreads
            me={me}
            threads={threadsRead.data?.threads ?? null}
            error={threadsRead.error}
            now={now}
            onOpen={openThread}
          />
        </div>
      )}
    </div>
  );
}

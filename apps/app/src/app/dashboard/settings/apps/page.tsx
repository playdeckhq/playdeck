"use client";

import { useState } from "react";
import { Check, Copy, PlugZap } from "@/components/ui/icons";

// The MCP endpoint is served by the memory service. A server that runs without it has no address to give, and
// the page says so instead of showing one that does not answer.
const MEMORY_API = (process.env.NEXT_PUBLIC_MEMORY_API_URL || "").replace(/\/+$/, "");
const MCP_URL = (process.env.NEXT_PUBLIC_MCP_URL || (MEMORY_API ? `${MEMORY_API}/mcp` : "")).replace(/\/+$/, "");

type Client = {
  name: string;
  steps: string[];
  /** What to paste or run. Absent for a client whose sign-in has not been confirmed to work. */
  config?: (url: string) => string;
};

const CLIENTS: Client[] = [
  {
    name: "Desktop AI app",
    steps: [
      "In the app's settings, find connectors or MCP servers and add a custom remote server with this address.",
      "Connect, then sign in to Playdeck and approve in your browser.",
    ],
    config: (url) => url,
  },
  {
    name: "Coding agent in a terminal",
    steps: [
      "Add a remote MCP server named playdeck over HTTP: merge this into the agent's MCP settings file, or give the same name and address to its mcp add command.",
      "Run the agent's MCP sign-in for playdeck, then sign in to Playdeck and approve in your browser.",
    ],
    config: (url) => JSON.stringify({ mcpServers: { playdeck: { type: "http", url } } }, null, 2),
  },
  {
    name: "Chat app on the web",
    steps: [
      "In the chat app's settings, add a custom MCP server or connector with this address. Not every app or plan has this.",
      "Connect, then sign in to Playdeck and approve in your browser.",
    ],
    config: (url) => url,
  },
  {
    name: "Codex",
    steps: ["Run this in your terminal.", "Run codex mcp login playdeck, then sign in to Playdeck and approve in your browser."],
    config: (url) => `codex mcp add playdeck --url ${url}`,
  },
  {
    name: "Cursor",
    steps: ["Open Settings, then MCP, then Add new global MCP server, and merge this into mcp.json.", "Connect, then sign in to Playdeck in your browser."],
    config: (url) => JSON.stringify({ mcpServers: { playdeck: { url } } }, null, 2),
  },
  {
    name: "Kilo CLI",
    steps: ["Merge this into your Kilo MCP settings, keeping the servers already there.", "Run kilo mcp auth playdeck, then sign in to Playdeck and approve in your browser."],
    config: (url) => JSON.stringify({ mcp: { playdeck: { type: "remote", url } } }, null, 2),
  },
  {
    name: "OpenCode",
    steps: ["Merge this into opencode.json, keeping the servers already there. Version 1 uses mcp.playdeck instead.", "Run opencode mcp auth playdeck, then sign in to Playdeck and approve in your browser."],
    config: (url) => JSON.stringify({ mcp: { servers: { playdeck: { type: "remote", url } } } }, null, 2),
  },
];

const BRINGS = [
  { title: "Memory", desc: "What you told your agent, in every tool you use." },
  { title: "Calendar and mail", desc: "Checks your calendar, books meetings, sends mail you approve." },
  { title: "People", desc: "Finds people on Playdeck and looks up public profiles." },
  { title: "Notion", desc: "Reads and edits the pages you connected." },
  { title: "Pages", desc: "Turns a conversation into a web page you can share." },
];

export default function ConnectPage() {
  const [selected, setSelected] = useState(0);
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState("");
  const client = CLIENTS[selected];
  const config = MCP_URL ? client.config?.(MCP_URL) : undefined;

  async function copy() {
    if (!config) return;
    try {
      await navigator.clipboard.writeText(config);
      setCopyError("");
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopyError("Copying did not work in this browser. Select the text and copy it by hand.");
    }
  }

  if (!MCP_URL) {
    return (
      <div className="mcp-page">
        <div className="mcp-off">
          <span className="pd-rec-ico" aria-hidden="true">
            <PlugZap size={16} />
          </span>
          <b>This is not available yet.</b>
          <p>
            When it is, the assistant in another app, such as your code editor or your chat app, can use your
            agent: its memory, your calendar, the people it knows.
          </p>
        </div>
        <ul className="mcp-brings mcp-brings--row" aria-label="What your agent brings to an app you connect">
          {BRINGS.map((item) => (
            <li key={item.title}>
              <b>{item.title}</b>
              <span>{item.desc}</span>
            </li>
          ))}
        </ul>
      </div>
    );
  }

  return (
    <div className="mcp-page">
      <p className="mcp-intro">
        Pick the app you want to use your agent from. The app opens your browser to ask for your approval; this
        page never hands out a password or a key.
      </p>
      <div className="pd-seg mcp-clients" role="tablist" aria-label="Apps">
        {CLIENTS.map((item, index) => (
          <button
            key={item.name}
            role="tab"
            aria-selected={selected === index}
            type="button"
            className={selected === index ? "is-on" : undefined}
            onClick={() => {
              setSelected(index);
              setCopied(false);
            }}
          >
            {item.name}
          </button>
        ))}
      </div>

      <div className="mcp-cols">
        <section className="mcp-steps" aria-label={`Set up ${client.name}`}>
          <ol>
            {client.steps.map((step, index) => (
              <li key={step}>
                <p>{step}</p>
                {index === 0 && config && (
                  <div className="mcp-code">
                    <pre>{config}</pre>
                    <button type="button" className="pd-btn" onClick={() => void copy()}>
                      {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
                      {copied ? "Copied" : "Copy"}
                    </button>
                  </div>
                )}
              </li>
            ))}
          </ol>
          {copyError && (
            <p role="alert" className="mcp-error">
              {copyError}
            </p>
          )}
          <p className="mcp-note">
            Approving gives that app the same reach your agent has: memory, your card and the apps in your
            vault. You can take it back at any time by removing the connection in that app.
          </p>
        </section>
        <aside className="mcp-side">
          <h2>What your agent brings</h2>
          <ul className="mcp-brings">
            {BRINGS.map((item) => (
              <li key={item.title}>
                <b>{item.title}</b>
                <span>{item.desc}</span>
              </li>
            ))}
          </ul>
        </aside>
      </div>
    </div>
  );
}

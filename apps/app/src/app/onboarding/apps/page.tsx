"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Check, ExternalLink, MessageSquareText, Unplug } from "@/components/ui/icons";
import { useDashboard } from "@/contexts/DashboardContext";
import { authFetch, getOAuthConnectCode, getTelegramLinkCode } from "@/lib/api";
import { patchOnboardingMeta, stepToPath } from "@/lib/onboarding";

const API_BASE = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";
const TELEGRAM_BOT = (process.env.NEXT_PUBLIC_TELEGRAM_BOT ?? "").trim().replace(/^@/, "");

type AppId = "calendar" | "drive" | "notion" | "github" | "linkedin" | "telegram" | "gmail";

interface AppCard {
  id: AppId;
  name: string;
  does: string;
  /** The API's name for the registration this app needs on the server. */
  provider: string;
}

// What each app lets it do, in the person's words.
const APPS: AppCard[] = [
  { id: "calendar", name: "Calendar", does: "Offer real free times and book what you approve", provider: "google" },
  { id: "drive", name: "Drive", does: "Read the files you open with it, nothing else", provider: "google" },
  { id: "notion", name: "Notion", does: "Read the pages you pick", provider: "notion" },
  { id: "github", name: "GitHub", does: "Know what you are building, read-only", provider: "github" },
  { id: "linkedin", name: "LinkedIn", does: "Post for you, only after your yes", provider: "linkedin" },
  { id: "telegram", name: "Telegram", does: "Reach it from your phone", provider: "telegram" },
  // Google has not reviewed the app for mail yet, so its sign-in shows a warning first and lets 100 people in.
  { id: "gmail", name: "Gmail", does: "Read your mail and draft replies that wait for your yes", provider: "google" },
];

interface Connections {
  setUp: Record<string, boolean>;
  connected: Set<AppId>;
}

async function readConnections(): Promise<Connections> {
  const res = await authFetch(`${API_BASE}/api/connections/`);
  if (!res.ok) throw new Error(`connections answered ${res.status}`);
  const data = await res.json();
  const c = data?.connections ?? {};
  const google = c.google?.connected === true ? String(c.google?.scopes ?? "") : "";
  const connected = new Set<AppId>();
  if (google.includes("calendar")) connected.add("calendar");
  if (google.includes("drive.file")) connected.add("drive");
  if (google.includes("gmail")) connected.add("gmail");
  if (c.notion?.connected) connected.add("notion");
  if (c.github?.connected) connected.add("github");
  if (c.linkedin?.connected) connected.add("linkedin");
  if (c.telegram?.connected) connected.add("telegram");
  return { setUp: data?.set_up ?? {}, connected };
}

export default function AppsStep() {
  const router = useRouter();
  const { refreshOnboarding } = useDashboard();
  const [state, setState] = useState<Connections | null>(null);
  const [working, setWorking] = useState<AppId | "next" | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  const refresh = useCallback(() => {
    readConnections()
      .then(setState)
      .catch((err: unknown) => {
        console.warn("[onboarding] reading connections failed", err);
        setState({ setUp: {}, connected: new Set() });
      });
  }, []);

  // Telegram finishes in another tab, so the list is read again whenever the person comes back to this one.
  useEffect(() => {
    refresh();
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [refresh]);

  const available = (app: AppCard): boolean => {
    if (app.id === "telegram" && !TELEGRAM_BOT) return false;
    // An API that does not say which apps it has is taken to have them all, as on the Apps page.
    return state?.setUp[app.provider] !== false;
  };

  const connect = async (app: AppCard) => {
    setProblem(null);
    if (app.id === "telegram") {
      // Opened before the code arrives: a window opened after an await is treated as a pop-up and blocked.
      const tab = window.open("", "_blank");
      setWorking(app.id);
      try {
        const code = await getTelegramLinkCode();
        const link = `https://t.me/${TELEGRAM_BOT}?start=${encodeURIComponent(code)}`;
        if (tab) tab.location.assign(link);
        else window.location.assign(link);
      } catch (err) {
        tab?.close();
        console.warn("[onboarding] Telegram link code failed", err);
        setProblem("Telegram did not open. Try again.");
      } finally {
        setWorking(null);
      }
      return;
    }
    setWorking(app.id);
    try {
      const code = encodeURIComponent(await getOAuthConnectCode());
      // Google's two are asked for by the name the API gives that set of permissions.
      const url =
        app.id === "calendar" || app.id === "drive" || app.id === "gmail"
          ? `${API_BASE}/api/oauth/google/authorize?features=${app.id === "drive" ? "docs" : app.id}&code=${code}`
          : `${API_BASE}/api/oauth/${app.id}/authorize?code=${code}`;
      // The provider sends the person back into the app, which brings them to this screen again.
      window.location.assign(url);
    } catch (err) {
      console.warn("[onboarding] starting a connection failed", err);
      setProblem("That did not start. Try again.");
      setWorking(null);
    }
  };

  const next = async () => {
    setWorking("next");
    await patchOnboardingMeta({ apps_seen: true });
    router.replace(stepToPath((await refreshOnboarding()) ?? "rules"));
  };

  const count = state?.connected.size ?? 0;

  return (
    <section className="ob-stage ob-stage--apps">
      <div className="ob-words">
        <h1>Choose the apps your Playdeck may use.</h1>
        <p className="ob-lede">Connect any, or none for now. You can add more later from the Vault page.</p>
      </div>

      <div className="ob-split">
        <ul className="ob-card ob-apps">
          {APPS.map((app) => {
            const isOn = state?.connected.has(app.id) ?? false;
            const can = available(app);
            return (
              <li key={app.id} className={isOn ? "is-on" : can ? undefined : "is-off"}>
                <img src={`/apps/${app.id}.svg`} alt="" width={26} height={26} />
                <span className="ob-apps-words">
                  <b>{app.name}</b>
                  <small>{app.does}</small>
                </span>
                {isOn ? (
                  <span className="ob-pill ob-pill--done">
                    <Check size={13} aria-hidden="true" />
                    Connected
                  </span>
                ) : can ? (
                  <button
                    type="button"
                    className="ob-apps-btn"
                    onClick={() => void connect(app)}
                    disabled={state === null || working !== null}
                    aria-label={`Connect ${app.name}`}
                  >
                    {working === app.id ? "Opening…" : "Connect"}
                  </button>
                ) : (
                  <span className="ob-pill">Not set up</span>
                )}
              </li>
            );
          })}
        </ul>

        <div className="ob-aside">
          <h2>Only what you allow</h2>
          <ul>
            <li>
              <ExternalLink size={16} aria-hidden="true" />
              <span>Each app opens on its own page and asks only for the permissions listed here.</span>
            </li>
            <li>
              <MessageSquareText size={16} aria-hidden="true" />
              <span>Mail, posts and messages it writes for you wait for your yes before they go out.</span>
            </li>
            <li>
              <Unplug size={16} aria-hidden="true" />
              <span>Disconnecting later also withdraws the access at the app.</span>
            </li>
          </ul>
          <div className="ob-aside-foot">
            {problem && (
              <p className="ob-error" role="alert">
                {problem}
              </p>
            )}
            <button type="button" className="ob-btn" onClick={() => void next()} disabled={working !== null}>
              {working === "next" ? "One sec…" : count > 0 ? "Continue" : "Skip for now"}
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}

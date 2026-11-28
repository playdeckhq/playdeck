"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Download } from "lucide-react";

import DeleteAccountModal from "@/components/settings/DeleteAccountModal";
import { useDashboard } from "@/contexts/DashboardContext";
import { downloadEverything } from "@/lib/account-export";
import { apiFailure, apiGet, authFetch } from "@/lib/api";
import { messageOf } from "@/lib/concordium";
import { clientOrigin } from "@/lib/origin";
import { getSupabase } from "@/lib/supabase";
import { CHAIN_UI } from "@/lib/chainUi";

const API = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";

const IN_THE_FILE = [
  "Your card, your rules and your brief",
  "Everything your replica remembers about you, opened with your key",
  "How your replica has learned to write like you",
  CHAIN_UI ? "Every receipt, with its hash and its anchor on Concordium" : "Every receipt, with its hash",
  "The apps you connected and when, without any of their keys",
  "Your conversations, to-dos and contacts",
];

interface PersonaStatus {
  deployed: boolean;
  name?: string;
}

/** /dashboard/settings/data: take everything with you, or delete it all. */
export default function DataPage() {
  const { user } = useDashboard();
  const userId = user?.id;

  const [personaName, setPersonaName] = useState<string | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [downloadNote, setDownloadNote] = useState<{ tone: "ok" | "fail"; text: string } | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  // The delete dialog asks the owner to type their persona's name, so the name is read once.
  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    apiGet<PersonaStatus>(`/api/persona/${userId}/status`)
      .then((status) => {
        if (!cancelled) setPersonaName(status.deployed ? (status.name ?? null) : null);
      })
      .catch((cause: unknown) => {
        // The dialog then asks for the words "your account" instead, which still has to be typed.
        console.error("Reading the persona's name failed", cause);
      });
    return () => {
      cancelled = true;
    };
  }, [userId]);

  const download = async () => {
    setDownloading(true);
    setDownloadNote(null);
    try {
      await downloadEverything();
      setDownloadNote({ tone: "ok", text: "Downloaded. A receipt for it is on your record." });
    } catch (cause) {
      console.error("Downloading everything failed", cause);
      setDownloadNote({ tone: "fail", text: messageOf(cause) });
    } finally {
      setDownloading(false);
    }
  };

  const deleteAccount = async () => {
    if (!userId) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      const res = await authFetch(`${API}/api/persona/${userId}/account`, { method: "DELETE" });
      if (!res.ok) throw await apiFailure(res);
      try {
        const { error } = await getSupabase().auth.signOut();
        if (error) console.error("Sign out failed:", error.message);
      } catch (err) {
        console.error("Sign out failed:", err);
      }
      window.location.assign(`${clientOrigin()}/`);
    } catch (cause) {
      console.error("deleting the account failed", cause);
      // The API says in plain words when nothing was deleted, and that is what the owner should read.
      setDeleteError(messageOf(cause));
      setDeleting(false);
    }
  };

  return (
    <div className="settings-main dex-page">
      <div className="settings-header">
        <h1 className="display-s">Your data</h1>
        <p className="body secondary">
          Everything your replica keeps about you is yours. Take it with you as one file, or delete all of it.
        </p>
      </div>

      <section className="dex-sec" aria-labelledby="dex-take">
        <h2 className="dex-h" id="dex-take">
          Take everything with you
        </h2>
        <div className="dex-rows">
          <div className="dex-row">
            <div className="dex-words">
              <b>One file with all of it</b>
              <ul className="dex-list">
                {IN_THE_FILE.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </div>
            <button
              type="button"
              className="pd-btn pd-btn--primary"
              onClick={() => void download()}
              disabled={downloading || !userId}
            >
              <Download size={14} aria-hidden="true" />
              {downloading ? "Gathering…" : "Download everything"}
            </button>
          </div>
        </div>
        <p className="dex-sub">
          The file holds your memory in plain words, so keep it somewhere only you can open.
        </p>
        {downloadNote && (
          <p
            className={`dex-line dex-line--${downloadNote.tone}`}
            role={downloadNote.tone === "fail" ? "alert" : "status"}
          >
            {downloadNote.text}
          </p>
        )}
      </section>

      <section className="dex-sec" aria-labelledby="dex-delete">
        <h2 className="dex-h" id="dex-delete">
          Delete everything
        </h2>
        <div className="dex-rows">
          <div className="dex-row">
            <div className="dex-words">
              <b>Delete account</b>
              <span>
                Deleting removes your replica, what it remembers, your conversations, the apps you connected and
                your receipts. It cannot be undone, so download your data first.{" "}
                <Link href="/data-deletion">What stays, and why</Link>
              </span>
            </div>
            <button
              type="button"
              className="pd-btn dex-btn-danger"
              onClick={() => setDeleteOpen(true)}
              disabled={!userId}
            >
              Delete account
            </button>
          </div>
        </div>
      </section>

      {deleteOpen && (
        <DeleteAccountModal
          personaName={personaName ?? "your account"}
          deleting={deleting}
          error={deleteError}
          onCancel={() => {
            if (!deleting) {
              setDeleteOpen(false);
              setDeleteError(null);
            }
          }}
          onConfirm={() => void deleteAccount()}
        />
      )}
    </div>
  );
}

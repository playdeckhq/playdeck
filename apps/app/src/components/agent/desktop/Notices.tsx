"use client";

import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { X } from "@/components/ui/icons";

import type { DeskApp } from "@/lib/agent-desktop";

import { AppIcon } from "./AppIcon";

export interface NoticeAction {
  label: string;
  onPress: () => void;
  /** The action most people want: drawn as the default button. */
  isMain?: boolean;
  disabled?: boolean;
}

export interface Notice {
  id: string;
  /** The app the notice is from, for its icon. */
  app: DeskApp;
  title: string;
  text: string;
  actions?: NoticeAction[];
  /** Absent for a notice that stays until what it tells is over. */
  onClose?: () => void;
}

/** Notices at the top right of the desktop, newest first, each from one of the agent's apps. */
export function Notices({ notices }: { notices: Notice[] }) {
  const still = useReducedMotion();
  return (
    <div className="dk-notices" aria-live="polite">
      <AnimatePresence initial={false}>
        {notices.map((notice) => (
          <motion.article
            key={notice.id}
            className="dk-notice"
            layout={!still}
            initial={still ? false : { opacity: 0, x: 40 }}
            animate={{ opacity: 1, x: 0 }}
            exit={still ? { opacity: 0 } : { opacity: 0, x: 40 }}
            transition={{ type: "spring", stiffness: 420, damping: 34 }}
          >
            <AppIcon app={notice.app} size={30} />
            <div className="dk-notice-words">
              <b>{notice.title}</b>
              <p>{notice.text}</p>
              {notice.actions && notice.actions.length > 0 && (
                <div className="dk-notice-acts">
                  {notice.actions.map((action) => (
                    <button key={action.label} type="button" className={action.isMain ? "dk-push dk-push--main" : "dk-push"} onClick={action.onPress} disabled={action.disabled}>
                      {action.label}
                    </button>
                  ))}
                </div>
              )}
            </div>
            {notice.onClose && (
              <button type="button" className="dk-notice-close" onClick={notice.onClose} aria-label="Put this notice away">
                <X size={11} strokeWidth={2.6} />
              </button>
            )}
          </motion.article>
        ))}
      </AnimatePresence>
    </div>
  );
}

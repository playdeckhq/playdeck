import type { ActionSummaryItem } from "@/components/chat/types";

// Same marks the API reads in agent/orchestrator.py (_extract_action_summary_tag).
const STATUS_BY_MARK: Record<string, ActionSummaryItem["status"]> = {
  "✅": "done",
  "⏳": "waiting",
  "⚠": "error",
  "📅": "none",
  "📄": "done",
};

// The whole <action_summary>…</action_summary> block the persona ends a reply with, tags included.
const SUMMARY_BLOCK = /<action_summary>\s*([\s\S]*?)\s*<\/action_summary>/i;
// An emoji variation selector that can follow a mark, as in "⚠️".
const VARIATION_SELECTOR = /^️/;

/**
 * A saved reply split into its text and its status list.
 *
 * The API saves the reply as the persona wrote it, summary block included, and only the live answer arrives with the
 * block already taken out; a reply read back from history has to be split here or the raw tags show.
 */
export function splitActionSummary(content: string): { text: string; summary: ActionSummaryItem[] } {
  const match = SUMMARY_BLOCK.exec(content);
  if (!match) return { text: content, summary: [] };
  const summary: ActionSummaryItem[] = [];
  for (const raw of match[1].split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const mark = Array.from(line)[0];
    const status = STATUS_BY_MARK[mark];
    const label = status ? line.slice(mark.length).replace(VARIATION_SELECTOR, "").trim() : line;
    if (label) summary.push(status ? { status, label, icon: mark } : { status: "done", label });
  }
  return { text: content.replace(SUMMARY_BLOCK, "").trim(), summary };
}

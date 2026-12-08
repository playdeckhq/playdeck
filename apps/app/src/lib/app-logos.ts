// The apps with a logo in /public/apps. A receipt or step can name other sources ("memory", "agent", "concordium"),
// which have no logo file, so callers fall back to a general mark for those instead of asking for a missing file.
const APP_LOGOS: ReadonlySet<string> = new Set([
  "calendar",
  "drive",
  "github",
  "gmail",
  "linkedin",
  "notion",
  "slack",
  "telegram",
  "x",
]);

export function hasAppLogo(app: string | null | undefined): app is string {
  return typeof app === "string" && APP_LOGOS.has(app);
}

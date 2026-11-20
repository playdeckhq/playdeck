import { getOAuthConnectCode } from "@/lib/api";

const API = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";
const KEY = "playdeck:connect-started-on";

/**
 * Starts connecting the owner's Google calendar straight from where they are, in one click, and remembers that
 * page. Every provider sends the person back to the Apps page; that page then returns them here (see
 * `takeConnectStart`), so connecting from Today does not leave them on a page they never opened.
 */
export async function connectGoogleCalendarFrom(path: string): Promise<void> {
  const code = await getOAuthConnectCode();
  try {
    window.sessionStorage.setItem(KEY, path);
  } catch (error: unknown) {
    // Without storage the person still connects; they are only left on the Apps page afterwards.
    console.warn("Connect: could not remember the page to return to.", error);
  }
  window.location.href = `${API}/api/oauth/google/authorize?features=calendar&code=${encodeURIComponent(code)}`;
}

/** The page a connect was started from, read once. Null when it was started on the Apps page itself. */
export function takeConnectStart(): string | null {
  try {
    const path = window.sessionStorage.getItem(KEY);
    window.sessionStorage.removeItem(KEY);
    return path;
  } catch (error: unknown) {
    console.warn("Connect: could not read the page to return to.", error);
    return null;
  }
}

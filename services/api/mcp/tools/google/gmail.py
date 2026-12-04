"""
Gmail MCP Tools
Allows the agent to search, read, and send emails.
"""

from googleapiclient.discovery import build
from mcp.tools.google.common import get_google_creds
from mcp.tools.error_utils import friendly_error
from agent import disclosure
import base64
import html
import re
from email.message import EmailMessage
from email.mime.text import MIMEText
from email.utils import parseaddr

def _get_gmail_service(user_id: str):
    """Build a Gmail API service."""
    creds = get_google_creds(user_id)
    return build("gmail", "v1", credentials=creds)

def search_emails(user_id: str, query: str, max_results: int = 10) -> dict:
    """
    Search for email messages matching a query.
    
    Args:
        user_id: Platform user ID
        query: Gmail search query (e.g. "from:boss", "is:unread")
        max_results: Max messages to return
    """
    try:
        service = _get_gmail_service(user_id)
        results = service.users().messages().list(userId="me", q=query, maxResults=max_results).execute()
        messages = results.get("messages", [])
        
        # Hydrate messages with snippets
        hydrated = []
        for msg in messages:
            m = service.users().messages().get(userId="me", id=msg["id"], format="minimal").execute()
            hydrated.append({
                "id": m["id"],
                "threadId": m["threadId"],
                "snippet": m.get("snippet", ""),
            })
            
        return {"success": True, "messages": hydrated, "query": query}
    except Exception as e:
        print(f"[gmail] Error searching: {type(e).__name__}")
        return friendly_error("search your emails", e)

def get_email_details(user_id: str, message_id: str) -> dict:
    """
    Get full details of a specific email message.

    Returns `thread_id` and `message_id_header` (the RFC Message-ID header,
    distinct from Gmail's own `id`) alongside the body — pass BOTH of those
    to `send_email`'s `thread_id`/`in_reply_to_message_id` when replying so
    the reply lands in this exact thread instead of Gmail guessing from the
    subject line alone (which can attach it to the wrong thread when
    subjects repeat).
    """
    try:
        service = _get_gmail_service(user_id)
        msg = service.users().messages().get(userId="me", id=message_id, format="full").execute()

        headers = msg.get("payload", {}).get("headers", [])
        subject = next((h["value"] for h in headers if h["name"].lower() == "subject"), "No Subject")
        sender = next((h["value"] for h in headers if h["name"].lower() == "from"), "Unknown")
        date = next((h["value"] for h in headers if h["name"].lower() == "date"), "")
        message_id_header = next((h["value"] for h in headers if h["name"].lower() == "message-id"), "")

        # Basic body extraction (plain text)
        body = ""
        payload = msg.get("payload", {})
        if "parts" in payload:
            for part in payload["parts"]:
                if part["mimeType"] == "text/plain":
                    data = part.get("body", {}).get("data", "")
                    body += base64.urlsafe_b64decode(data).decode('utf-8')
        else:
            data = payload.get("body", {}).get("data", "")
            if data:
                body = base64.urlsafe_b64decode(data).decode('utf-8')

        return {
            "success": True,
            "id": message_id,
            "thread_id": msg.get("threadId", ""),
            "message_id_header": message_id_header,
            "from": sender,
            "subject": subject,
            "date": date,
            "body": body[:5000] # Limit to avoid huge tokens
        }
    except Exception as e:
        return friendly_error("read that email", e)

def send_email(
    user_id: str,
    to: str,
    subject: str,
    body: str,
    thread_id: str = "",
    in_reply_to_message_id: str = "",
) -> dict:
    """
    Send an email message.

    To REPLY within an existing conversation instead of starting a new one,
    first call `get_email_details` on the message you're replying to, then
    pass its `thread_id` and `message_id_header` here as `thread_id` and
    `in_reply_to_message_id`. Without both of these, Gmail has to guess the
    right thread from the subject line alone, which can misfile the reply
    into an unrelated thread that happens to share a similar subject.
    """
    try:
        service = _get_gmail_service(user_id)
        # Every mail the persona sends says whose persona sent it, and whether that owner is verified.
        message = MIMEText(disclosure.signed(body, disclosure.outgoing_line(user_id)))
        message["to"] = to
        message["subject"] = subject
        if in_reply_to_message_id:
            message["In-Reply-To"] = in_reply_to_message_id
            message["References"] = in_reply_to_message_id

        raw_message = base64.urlsafe_b64encode(message.as_bytes()).decode('utf-8')

        send_body: dict = {"raw": raw_message}
        if thread_id:
            send_body["threadId"] = thread_id

        sent_msg = service.users().messages().send(userId="me", body=send_body).execute()
        return {"success": True, "message_id": sent_msg["id"], "thread_id": sent_msg.get("threadId", "")}
    except Exception as e:
        return friendly_error("send the email", e)

def list_recent_threads(user_id: str, max_results: int = 10) -> dict:
    """
    List recent email threads.
    """
    try:
        service = _get_gmail_service(user_id)
        results = service.users().threads().list(userId="me", maxResults=max_results).execute()
        threads = results.get("threads", [])
        return {"success": True, "threads": threads}
    except Exception as e:
        return friendly_error("list recent email threads", e)


# ── Drafts ──────────────────────────────────────────────────────────

# The search for threads that may want a reply. Promotions and social updates never come from a person waiting on
# the owner, so they are left out before any thread is fetched.
_NEEDS_REPLY_QUERY = "in:inbox newer_than:3d -category:promotions -category:social"
# A thread can be skipped (a newsletter, the owner's own last word), so more are looked at than asked for.
_THREADS_SCANNED_PER_RESULT = 4
_MAX_THREADS_SCANNED = 50
_HEADERS_FOR_REPLY = [
    "From", "To", "Subject", "Date", "Message-ID", "References",
    "List-Unsubscribe", "List-Id", "Precedence", "Auto-Submitted",
]
# The local part of a sender address that no person reads: noreply@, do-not-reply@, mailer-daemon@,
# notifications@, bounce+tag@ and the like.
_UNATTENDED_SENDER = re.compile(
    r"^(no[-_.]?reply|do[-_.]?not[-_.]?reply|mailer[-_.]?daemon|postmaster|notifications?|bounces?)([+._-].*)?@",
    re.IGNORECASE,
)
_BULK_PRECEDENCE = {"bulk", "list", "junk"}
# A thread for a reply is read back this far, each message cut to this length: enough for the context of a reply.
_MESSAGES_READ = 6
_MESSAGE_CHARS = 3000
_INSUFFICIENT_SCOPE_HINT = "Reconnect Gmail on the Vault page and allow Playdeck to manage drafts."


def _header(headers: list[dict], name: str) -> str:
    wanted = name.lower()
    return next((h.get("value", "") for h in headers if h.get("name", "").lower() == wanted), "")


def is_automated(headers: list[dict]) -> bool:
    """True for a message no person is waiting on an answer to: a mailing list, bulk mail or a no-reply sender."""
    if _header(headers, "List-Unsubscribe") or _header(headers, "List-Id"):
        return True
    if _header(headers, "Precedence").strip().lower() in _BULK_PRECEDENCE:
        return True
    # RFC 3834: any Auto-Submitted value other than "no" marks a message sent by a machine.
    auto_submitted = _header(headers, "Auto-Submitted").strip().lower()
    if auto_submitted and auto_submitted != "no":
        return True
    _name, address = parseaddr(_header(headers, "From"))
    return bool(_UNATTENDED_SENDER.match(address))


def _plain_text(payload: dict) -> str:
    """The text/plain body of a message, found at any depth of a multipart message."""
    if payload.get("mimeType") == "text/plain":
        data = payload.get("body", {}).get("data", "")
        return base64.urlsafe_b64decode(data).decode("utf-8", errors="replace") if data else ""
    return "".join(_plain_text(part) for part in payload.get("parts", []) or [])


def _without_quoted_history(text: str) -> str:
    """Drop the lines a mail client quotes from earlier messages ("> ..."): the thread already has them."""
    return "\n".join(line for line in text.splitlines() if not line.lstrip().startswith(">")).strip()


def _reply_view(msg: dict, with_body: bool) -> dict:
    headers = msg.get("payload", {}).get("headers", [])
    labels = msg.get("labelIds", []) or []
    view = {
        "id": msg.get("id", ""),
        "thread_id": msg.get("threadId", ""),
        "from": _header(headers, "From"),
        "to": _header(headers, "To"),
        "subject": _header(headers, "Subject"),
        "date": _header(headers, "Date"),
        "message_id_header": _header(headers, "Message-ID"),
        "references": _header(headers, "References"),
        "snippet": html.unescape(msg.get("snippet", "")),
        "unread": "UNREAD" in labels,
        # Gmail puts SENT on every message the owner sent, from any client or alias.
        "from_owner": "SENT" in labels,
        "is_draft": "DRAFT" in labels,
        "automated": is_automated(headers),
    }
    if with_body:
        body = _without_quoted_history(_plain_text(msg.get("payload", {}))) or view["snippet"]
        view["body"] = body[:_MESSAGE_CHARS]
    return view


def _needs_reply(thread: dict) -> dict | None:
    """The message to answer in this thread, or None when the owner had the last word, a draft already waits,
    or the last message came from a machine."""
    messages = [_reply_view(m, with_body=False) for m in thread.get("messages", [])]
    if not messages or any(m["is_draft"] for m in messages):
        return None
    last = messages[-1]
    if last["from_owner"] or last["automated"]:
        return None
    return last


def list_threads_needing_reply(user_id: str, max_results: int = 5) -> dict:
    """
    Inbox threads from the last 3 days whose last message is from someone else and wants an answer.

    Skipped: threads where the owner wrote last, threads that already hold a draft, and mail from lists,
    bulk senders and no-reply addresses. Newest first.
    """
    try:
        service = _get_gmail_service(user_id)
        wanted = max(1, max_results)
        scanned = min(_MAX_THREADS_SCANNED, wanted * _THREADS_SCANNED_PER_RESULT)
        listed = service.users().threads().list(userId="me", q=_NEEDS_REPLY_QUERY, maxResults=scanned).execute()
        found: list[dict] = []
        for summary in listed.get("threads", []):
            thread = service.users().threads().get(
                userId="me", id=summary["id"], format="metadata", metadataHeaders=_HEADERS_FOR_REPLY,
            ).execute()
            last = _needs_reply(thread)
            if last is None:
                continue
            found.append({
                "thread_id": thread.get("id", summary["id"]),
                "message_id": last["id"],
                "message_id_header": last["message_id_header"],
                "from": last["from"],
                "subject": last["subject"],
                "date": last["date"],
                "snippet": last["snippet"],
                "unread": last["unread"],
            })
            if len(found) >= wanted:
                break
        return {"success": True, "threads": found}
    except Exception as e:
        return friendly_error("read your Gmail inbox", e)


def read_thread(user_id: str, thread_id: str) -> dict:
    """The last messages of a thread with their plain-text bodies, oldest first, for writing a reply."""
    try:
        service = _get_gmail_service(user_id)
        thread = service.users().threads().get(userId="me", id=thread_id, format="full").execute()
        messages = [_reply_view(m, with_body=True) for m in thread.get("messages", [])]
        sent_or_received = [m for m in messages if not m["is_draft"]]
        return {
            "success": True,
            "thread_id": thread.get("id", thread_id),
            "has_draft": len(sent_or_received) < len(messages),
            "messages": sent_or_received[-_MESSAGES_READ:],
        }
    except Exception as e:
        return friendly_error("read that email thread", e)


def thread_of_message(user_id: str, message_id: str) -> dict:
    """The Gmail thread id a message belongs to."""
    try:
        service = _get_gmail_service(user_id)
        msg = service.users().messages().get(userId="me", id=message_id, format="minimal").execute()
        return {"success": True, "thread_id": msg.get("threadId", "")}
    except Exception as e:
        return friendly_error("find that email", e)


def create_draft(
    user_id: str,
    to: str,
    subject: str,
    body: str,
    thread_id: str | None = None,
    in_reply_to_message_id: str | None = None,
    references: str | None = None,
) -> dict:
    """
    Save a message in the owner's Gmail Drafts. Nothing is sent.

    For a reply, pass the thread id and the RFC Message-ID of the message being answered, and that message's own
    References header: the draft then carries In-Reply-To and the full References chain and sits in the thread.
    """
    try:
        message = EmailMessage()
        # The default policy refuses a header with a line break in it, so no header from an email can smuggle in
        # a Cc or Bcc line.
        message["To"] = to
        message["Subject"] = subject
        if in_reply_to_message_id:
            message["In-Reply-To"] = in_reply_to_message_id
            message["References"] = " ".join(filter(None, [(references or "").strip(), in_reply_to_message_id]))
        message.set_content(body)
    except ValueError as e:
        return friendly_error("save a draft in Gmail", e, hint="The address or subject of the draft is not valid.")

    try:
        service = _get_gmail_service(user_id)
        raw_message = base64.urlsafe_b64encode(message.as_bytes()).decode("utf-8")
        draft_message: dict = {"raw": raw_message}
        if thread_id:
            draft_message["threadId"] = thread_id
        draft = service.users().drafts().create(userId="me", body={"message": draft_message}).execute()
        saved = draft.get("message", {})
        return {
            "success": True,
            "draft_id": draft["id"],
            "message_id": saved.get("id", ""),
            "thread_id": saved.get("threadId", thread_id or ""),
        }
    except Exception as e:
        # A Google sign-in from before drafts were asked for grants gmail.send but not gmail.compose.
        hint = _INSUFFICIENT_SCOPE_HINT if "insufficient" in str(e).lower() else ""
        return friendly_error("save a draft in Gmail", e, hint=hint)

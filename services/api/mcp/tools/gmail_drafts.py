"""
Gmail drafts the persona writes in its owner's voice (agent/inbox_drafts.py). Principal-private: never added to an
external allowlist, since a foreign agent must not be able to read the owner's inbox through a draft.

Drafts are saved, never sent, so neither tool goes through approvals. Each draft writes its own receipt.
"""

from __future__ import annotations

from agent import inbox_drafts


async def draft_gmail_replies(user_id: str, max_threads: int = 5) -> dict:
    """
    Write replies to recent inbox emails that are waiting on the principal, in their voice, and save each one in
    their Gmail Drafts threaded on the email it answers. Nothing is sent.

    Args:
        user_id: The principal, filled in by the chat.
        max_threads: How many threads to answer, newest first (1 to 10).
    """
    return await inbox_drafts.draft_replies(user_id, max_threads)


async def draft_gmail_reply(user_id: str, message_id: str, instructions: str = "") -> dict:
    """
    Write one reply to a specific Gmail message, in the principal's voice, and save it in their Gmail Drafts threaded
    on that message. Nothing is sent.

    Args:
        user_id: The principal, filled in by the chat.
        message_id: The Gmail message id to answer, as search_gmail_emails returns it.
        instructions: What the principal wants the reply to say, in their words, if they said.
    """
    return await inbox_drafts.draft_reply(user_id, message_id, instructions)

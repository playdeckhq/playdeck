"""
Nudge Engine — detects things that need the user's attention and
surfaces them as actionable notifications.

Scans:
  1. Sealed memory: facts that can hold only one value at a time but hold two
  2. Supabase: pending approvals, stale connections, overdue todos
  3. Playdeck network: inactive connections, unread agent messages
"""

from __future__ import annotations

import asyncio
import logging
from datetime import datetime, timezone

import config
from agent import sealed_memory

logger = logging.getLogger(__name__)

# Predicates the connected apps write that can hold one value at a time, and how a nudge names them. Two values for
# one of these means the owner moved or changed jobs and the old fact stayed. Skills, projects and interests come
# many at a time and are never a conflict.
SINGLE_VALUE_PREDICATES = {
    "is_located_in": "location",
    "is_affiliated_with": "current role",
}
# How many remembered facts the conflict check reads, newest first.
CONFLICT_SCAN_FACTS = 200


async def scan_nudges(user_id: str) -> list[dict]:
    """Scan all sources for nudges that need the user's attention.

    Returns a list of nudge dicts with:
      - title: Short headline
      - body: Longer explanation
      - priority: "high" | "medium" | "low"
      - action: Optional suggested action string
    """
    nudges: list[dict] = []

    # Run all checks in parallel.
    checks = await asyncio.gather(
        _check_memory_contradictions(user_id),
        _check_pending_approvals(user_id),
        _check_overdue_todos(user_id),
        _check_stale_connections(user_id),
        return_exceptions=True,
    )

    for result in checks:
        if isinstance(result, list):
            nudges.extend(result)
        elif isinstance(result, Exception):
            logger.debug("[nudge] check failed: %s", result)

    # Sort by priority: high → medium → low.
    priority_order = {"high": 0, "medium": 1, "low": 2}
    nudges.sort(key=lambda n: priority_order.get(n.get("priority", "low"), 99))

    return nudges


async def push_nudge_to_user(user_id: str, nudge: dict) -> bool:
    """Push a single nudge to the user via Telegram or DB."""
    title = nudge.get("title", "Nudge")
    body = nudge.get("body", "")
    priority = nudge.get("priority", "low")

    # What needs the owner soon says so in words. The rest is just the note.
    message = f"**{'Soon: ' if priority == 'high' else ''}{title}**\n{body}"

    from agent.daily_brief import push_brief_to_user
    return await push_brief_to_user(user_id, message, kind="nudge")


# ── Nudge checks ─────────────────────────────────────────────────────


def conflicting_facts(facts: list[dict]) -> dict[str, list[dict]]:
    """Facts that disagree, by predicate: two or more different values for a predicate that holds one."""
    by_predicate: dict[str, dict[str, dict]] = {}
    for fact in facts:
        predicate = fact.get("predicate") or ""
        value = (fact.get("value") or fact.get("fact") or "").strip()
        if predicate in SINGLE_VALUE_PREDICATES and value:
            by_predicate.setdefault(predicate, {}).setdefault(value.lower(), fact)
    return {predicate: list(values.values()) for predicate, values in by_predicate.items() if len(values) >= 2}


async def _check_memory_contradictions(user_id: str) -> list[dict]:
    """Check for facts in sealed memory that disagree with each other."""
    if not sealed_memory.available():
        return []

    try:
        facts = await asyncio.to_thread(sealed_memory.everything, user_id, CONFLICT_SCAN_FACTS)
    except Exception as error:
        logger.warning("[nudge] sealed memory read failed for %s: %s", user_id, error)
        return []

    nudges = []
    for predicate, conflicting in conflicting_facts(facts).items():
        label = SINGLE_VALUE_PREDICATES[predicate]
        nudges.append({
            "title": f"Conflicting info: {label}",
            "body": (
                f"I have more than one {label} for you:\n"
                + "\n".join(f"- {fact['fact'][:80]}" for fact in conflicting[:3])
                + "\n\nWhich is correct? Forget the other in Vault, Memory."
            ),
            "priority": "medium",
        })

    return nudges[:2]  # Cap at 2 contradiction nudges


async def _check_pending_approvals(user_id: str) -> list[dict]:
    """Check for pending actions that need the user's approval."""
    nudges = []

    try:
        sb = config.get_supabase()

        # Pending approval items.
        approvals = (
            sb.table("pending_approvals")
            .select("id, tool_name, created_at")
            .eq("user_id", user_id)
            .eq("status", "pending")
            .limit(5)
            .execute()
        )
        if approvals.data:
            count = len(approvals.data)
            nudges.append({
                "title": f"{count} pending approval{'s' if count > 1 else ''}",
                "body": (
                    f"You have {count} action{'s' if count > 1 else ''} waiting for your approval. "
                    "Open the app to review — they won't execute until you approve."
                ),
                "priority": "high",
            })

    except Exception as e:
        logger.debug("[nudge] approvals check failed: %s", e)

    return nudges


async def _check_overdue_todos(user_id: str) -> list[dict]:
    """Check for todos that might be overdue."""
    nudges = []

    try:
        sb = config.get_supabase()

        # Check for todos created more than 2 days ago that aren't done.
        rows = (
            sb.table("brief_todos")
            .select("title, created_at")
            .eq("user_id", user_id)
            .eq("done", False)
            .order("created_at", desc=False)
            .execute()
        )
        if rows.data:
            now = datetime.now(timezone.utc)
            overdue = []
            for row in rows.data:
                created = row.get("created_at")
                if created:
                    try:
                        created_dt = datetime.fromisoformat(created.replace("Z", "+00:00"))
                        age_hours = (now - created_dt).total_seconds() / 3600
                        if age_hours > 48:  # 2 days
                            overdue.append(row.get("title", "Untitled todo"))
                    except Exception:
                        pass

            if overdue:
                nudges.append({
                    "title": f"{len(overdue)} overdue todo{'s' if len(overdue) > 1 else ''}",
                    "body": (
                        "You have items that have been on your list for over 2 days:\n"
                        + "\n".join(f"- {t[:80]}" for t in overdue[:5])
                    ),
                    "priority": "medium",
                })

    except Exception:
        pass

    return nudges


async def _check_stale_connections(user_id: str) -> list[dict]:
    """Check for Playdeck network connections that have gone stale."""
    nudges = []

    try:
        sb = config.get_supabase()

        # Check for pending connection requests that haven't been acted on.
        pending = (
            sb.table("dm_threads")
            .select("initiator_id, created_at")
            .eq("participant_id", user_id)
            .eq("status", "pending")
            .execute()
        )
        if pending.data:
            now = datetime.now(timezone.utc)
            stale = []
            for row in pending.data:
                created = row.get("created_at")
                if created:
                    try:
                        created_dt = datetime.fromisoformat(created.replace("Z", "+00:00"))
                        age_hours = (now - created_dt).total_seconds() / 3600
                        if age_hours > 48:  # 2 days
                            stale.append(row)
                    except Exception:
                        pass

            if stale:
                nudges.append({
                    "title": f"{len(stale)} stale connection request{'s' if len(stale) > 1 else ''}",
                    "body": (
                        f"You have {len(stale)} connection request{'s' if len(stale) > 1 else ''} "
                        "that have been waiting over 2 days. Accept or decline to keep your network clean."
                    ),
                    "priority": "low",
                })

    except Exception:
        pass

    return nudges

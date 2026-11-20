"""
Memory MCP Tools — persona-facing tools for long-term memory.

These tools let a persona's LLM query, add to and forget from its sealed memory of its principal
(agent/sealed_memory.py): Mem0 facts, encrypted per owner, each change receipted on the owner's chain.
"""

from __future__ import annotations

import asyncio

from agent import sealed_memory


# Where sealed memory cannot run (no seal key, as on a developer's machine) the Playbook stands in for it, so the
# persona never tells its owner that its memory is unreachable.
async def _playbook_notes(user_id: str) -> str:
    import asyncio

    from mcp.tools.brief import read_my_brief

    brief = await asyncio.to_thread(read_my_brief, user_id)
    content = (brief.get("content") or brief.get("fallback_description") or "").strip() if brief.get("success") else ""
    if not content:
        return "No notes about the principal yet. Ask them about themselves; what they share can go in their Playbook."
    return "What the principal's Playbook says about them:\n" + content


async def _note_in_playbook(user_id: str, fact: str) -> str:
    import asyncio

    from mcp.tools.brief import append_to_my_brief

    result = await asyncio.to_thread(append_to_my_brief, user_id, fact)
    if not result.get("success"):
        return f"Couldn't save that ({result.get('error') or 'unknown error'})."
    return f"Saved to the principal's Playbook: \"{fact}\""


async def what_do_you_know_about_me(user_id: str, topic: str | None = None) -> str:
    """Query the persona's long-term memory about the principal.

    Use this when the user asks questions like:
      - "What do you remember about me?"
      - "What do I have going on this week?"
      - "Have I talked about X before?"
      - "What are my goals?"

    Args:
        topic: Keyword or short phrase to filter memories (e.g. "startup", "health", "travel").
               Omit to return recent memories across all topics.
    """
    if not sealed_memory.available():
        return await _playbook_notes(user_id)
    if topic and topic.strip():
        facts = await asyncio.to_thread(sealed_memory.recall, user_id, topic.strip(), 15)
    else:
        facts = await asyncio.to_thread(sealed_memory.everything, user_id, 40)
    if not facts:
        if topic:
            return f"Nothing in your sealed memory about {topic!r} yet."
        return "Your sealed memory is empty so far. What the principal tells you in chats is kept there from now on."
    lines = "\n".join(f"- {fact['fact']}" for fact in facts)
    return f"From your sealed memory of the principal ({len(facts)} facts):\n{lines}"


async def remember_this(user_id: str, fact: str) -> str:
    """Persist a single fact the user explicitly wants remembered.

    Use this when the user says things like:
      - "Remember that I'm allergic to peanuts"
      - "Make a note: I prefer morning meetings"
      - "Don't forget my wife's birthday is June 12th"

    Args:
        fact: The exact fact to remember, phrased as a statement
              (e.g. "The principal is allergic to peanuts").
    """
    if not sealed_memory.available():
        return await _note_in_playbook(user_id, fact)
    kept = await asyncio.to_thread(sealed_memory.remember, user_id, fact)
    if not kept:
        return "Nothing to remember: the fact was empty."
    return f"Sealed in memory: \"{kept['fact']}\". A receipt of it is on the principal's record."


async def forget_this(user_id: str, fact_statement: str) -> str:
    """Remove or decay a fact the user wants forgotten.

    Use this when the user says things like:
      - "Forget that I said X"
      - "That's not true anymore"
      - "Remove that from my memory"

    Args:
        fact_statement: A substring or full statement matching a stored fact
                       to forget.
    """
    if not sealed_memory.available():
        return (
            "The only notes kept about the principal are in their Playbook. If the fact is there, read it with "
            "read_my_brief and write it back without that line using replace_my_brief."
        )
    gone = await asyncio.to_thread(sealed_memory.forget_matching, user_id, fact_statement)
    if not gone:
        return "No remembered fact matched that closely enough. Ask the principal which one, or point them to Vault, Memory."
    listed = "; ".join(f'"{fact}"' for fact in gone)
    return f"Forgotten: {listed}. The receipt of forgetting is on the principal's record."


async def remember_this_structured(user_id: str, predicate: str, value: str) -> str:
    """Write a single structured PRIVATE memory fact (predicate/value).

    Distinct from `remember_this` (free-text ingest) — this declares an
    explicit, high-confidence fact using a fixed predicate from the memory
    taxonomy. Use when the user states a crisp, durable fact that maps
    cleanly onto one of the supported predicates (e.g. "I'm building X" →
    is_building, "I'm learning Y" → is_learning).

    Args:
        predicate: A memory predicate from the allowed set (e.g. is_building,
                   is_working_on, is_learning, has_expertise_in, intends_to).
        value: The object of the fact (e.g. "an AI startup", "Rust").
    """
    return await remember_this(user_id, f"The principal {predicate.replace('_', ' ')} {value}")

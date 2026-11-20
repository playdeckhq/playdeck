"""
Digital Twin MCP Tools — persona-facing tools for style cloning,
personal knowledge Q&A, and async delegation.
"""

from __future__ import annotations

from agent import sealed_memory

# Facts from chats and from the owner's own words carry no predicate; they are grouped under this.
TOLD_ME_LABEL = "💬 What you've told me"


async def answer_like_me(user_id: str, question: str) -> str:
    """Answer a personal question using the principal's sealed memory.

    Use this when the user asks questions about themselves that require
    synthesizing information from past conversations, like:
      - "What was I working on in March?"
      - "What are my main priorities right now?"
      - "What do I know about AI agents?"
      - "Summarize what I've told you about my startup"
      - "What's my opinion on remote work?"

    This tool recalls the relevant remembered facts and synthesizes
    a natural answer in the principal's communication style.

    Args:
        question: A clear, specific question about the principal's life,
                  work, opinions, or knowledge.
    """
    if not sealed_memory.available():
        return "Sealed memory is not set up on this server, so there is nothing to answer from."

    from agent.digital_twin import answer_like_me as _answer

    return await _answer(user_id=user_id, question=question)


async def delegate_to_my_persona(
    user_id: str,
    task: str,
    target: str | None = None,
) -> str:
    """Delegate a task for the persona to complete asynchronously.

    Use this when the user wants you to do something that takes multiple
    steps or needs offline execution:
      - "Brief Sarah on the Q3 numbers and send it to her"
      - "Draft an email updating investors on our progress"
      - "Research competitors and compile a summary for me"
      - "Write a blog post about our launch and save it as a draft"

    The persona will:
      1. Gather relevant context from memory
      2. Draft the output in the principal's style
      3. Deliver to the target (if specified) or save as a draft

    Args:
        task: Clear description of what to produce.
        target: Optional recipient — a persona name, email, or "save as draft".
    """
    if not sealed_memory.available():
        return "Sealed memory is not set up on this server, so delegation has no context to work from."

    from agent.digital_twin import delegate_task

    result = await delegate_task(user_id=user_id, task=task, target=target)

    if result["status"] == "failed":
        return f"Delegation failed: {result.get('error', 'unknown error')}"

    draft = result.get("draft", "")
    response = ""

    if result.get("sent"):
        response = f"✅ Task completed and delivered to {target}.\n\n"
    else:
        response = "✅ Task completed. Here's the draft:\n\n"

    if draft:
        response += draft[:3000]  # Cap for display

    return response


async def what_do_i_really_know_about(
    user_id: str,
    topic: str,
) -> str:
    """Deep-dive into the principal's sealed memory on a specific topic.

    More comprehensive than 'what_do_you_know_about_me' — this dives
    into everything remembered on the topic, groups facts by category, and highlights
    contradictions or gaps.

    Use when the user asks:
      - "Tell me everything you know about my health goals"
      - "What's the full picture on my career history?"
      - "Show me everything you remember about Project Phoenix"

    Args:
        topic: A specific topic to deep-dive into.
    """
    if not sealed_memory.available():
        return "Sealed memory is not set up on this server."

    from agent.digital_twin import recall_facts
    from agent.nudge_engine import SINGLE_VALUE_PREDICATES, conflicting_facts

    facts = await recall_facts(user_id, topic, 30, threshold=0.3)

    if not facts:
        return f"I don't have any recorded facts about '{topic}' yet."

    # Group by predicate for structured presentation.
    by_predicate: dict[str, list] = {}
    for fact in facts:
        if not fact["predicate"]:
            by_predicate.setdefault(TOLD_ME_LABEL, []).append(fact)
            continue
        predicate_label = {
            "is_working_on": "💼 Working on",
            "has_goal": "🎯 Goals",
            "is_interested_in": "💡 Interests",
            "knows": "🧠 Knowledge",
            "prefers": "👍 Preferences",
            "dislikes": "👎 Dislikes",
            "built": "🛠 Built",
            "is_learning": "📚 Learning",
            "works_at": "🏢 Work",
            "is_affiliated_with": "🏢 Work",
            "lives_in": "🏠 Location",
            "is_located_in": "🏠 Location",
            "is_building": "🛠 Building",
            "has_role": "👤 Role",
            "has_skill": "⚡ Skills",
            "is_reading": "📖 Reading",
        }.get(fact["predicate"], f"📌 {fact['predicate']}")

        by_predicate.setdefault(predicate_label, []).append(fact)

    lines = [f"## Deep Dive: {topic}", ""]

    for label, grouped in by_predicate.items():
        lines.append(f"### {label}")
        for fact in grouped:
            lines.append(f"- {fact['value'] or fact['fact']}")
        lines.append("")

    contradictions = conflicting_facts(facts)
    if contradictions:
        lines.append("### ⚠️ Potential Contradictions")
        lines.append("I have conflicting information on these topics:")
        for predicate, conflicting in contradictions.items():
            values = " vs ".join(f'"{(fact["value"] or fact["fact"])[:60]}"' for fact in conflicting[:3])
            lines.append(f"- **{SINGLE_VALUE_PREDICATES[predicate]}**: {values}")
        lines.append("")

    lines.append(f"*Total facts on this topic: {len(facts)}*")

    return "\n".join(lines)


async def refresh_my_style(user_id: str) -> str:
    """Refresh the persona's understanding of the principal's communication style.

    Analyzes recent conversation history and updates the style profile.
    Use when the user notices the persona doesn't sound like them, or
    after a long period of conversation to keep the style fresh.

    No arguments needed — operates on the authenticated user.
    """
    from agent.digital_twin import extract_writing_style

    style = await extract_writing_style(user_id)

    if style.get("confidence", 0) < 0.4:
        return (
            f"I analyzed your recent messages but don't have enough data yet "
            f"({style.get('sample_count', 0)} messages found, need at least 8 "
            f"substantial ones). Keep chatting and I'll learn your style naturally."
        )

    return (
        f"✅ Style profile updated from {style.get('sample_count', 0)} recent messages.\n\n"
        f"- **Tone**: {style.get('tone', '?')}\n"
        f"- **Vocabulary**: {style.get('vocabulary_level', '?')}\n"
        f"- **Sentences**: {style.get('sentence_style', '?')} "
        f"(~{style.get('avg_sentence_words', '?')} words)\n"
        f"- **Confidence**: {style.get('confidence', 0):.0%}\n"
        f"- **Common phrases**: {', '.join(style.get('common_phrases', [])[:5]) or 'none yet'}\n\n"
        f"I'll use this to match your natural communication patterns."
    )

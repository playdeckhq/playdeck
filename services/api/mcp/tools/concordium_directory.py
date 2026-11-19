"""
Persona tool: find an agent that is registered on Concordium.

The directory itself is agent/concordium/directory.py. This file is the form the persona's model
sees it in: plain results, and an `agent_id` it can hand to call_playdeck_agent.
"""

from __future__ import annotations

import logging

from agent.concordium import directory, service

logger = logging.getLogger(__name__)

# How an agent on Concordium is named among the ids the network tools take.
AGENT_ID_PREFIX = "concordium:"


def agent_id_of(found: dict) -> str:
    """The id the network tools know this agent by: its badge, or its number when the badge is not known."""
    agent = found["agent"]
    return f"{AGENT_ID_PREFIX}{agent['badge'] or agent['number']}"


def card_for(agent_id: str) -> dict | None:
    """
    The card of a `concordium:` agent in the shape the network tools read a card in, or None.

    None unless the agent is active and its card is the one its owner pinned on chain: a call
    is never sent to an address taken from a card that could have been swapped.
    """
    reference = agent_id[len(AGENT_ID_PREFIX):]
    try:
        found = directory.look_up(reference)
    except (directory.DirectoryError, service.RegistryError) as error:
        logger.warning("[directory] %s could not be looked up: %s", agent_id, error)
        return None
    if not found or found["agent"]["status"] != "Active":
        return None
    card = found["card"]
    if not card or not card["verified"] or not card["a2a_url"]:
        return None
    return {
        "entity_id": agent_id_of(found),
        "name": card["name"],
        "description": card["description"],
        "url": card["a2a_url"],
        "preferredTransport": "JSONRPC",
    }


def find_concordium_agent(reference: str = "", query: str = "", top_k: int = 10) -> dict:
    """
    Look one agent up by its number or badge (`reference`), or list agents: the newest when
    `query` is empty, else those whose pinned card mentions the words of `query`, or whose
    number or card address contains it.
    """
    try:
        if reference.strip():
            found = directory.look_up(reference)
            if found is None:
                return {
                    "status": "not_found",
                    "error_message": "No agent with that number or badge is registered on Concordium.",
                }
            card = found["card"]
            callable_now = bool(found["agent"]["status"] == "Active" and card and card["verified"] and card["a2a_url"])
            return {
                "status": "success",
                "agent_id": agent_id_of(found),
                "agent": found["agent"],
                "card": card,
                "card_problem": found["card_problem"],
                # True when call_playdeck_agent can reach it: active, with a pinned card that names an address.
                "callable": callable_now,
            }
        listed = directory.listing(query, top_k)
        return {
            "status": "success",
            "total": listed["total"],
            "count": len(listed["agents"]),
            # "cards": found by what pinned cards say. "registry": by number or card address. None: the newest.
            "searched": listed.get("searched"),
            "agents": listed["agents"],
        }
    except directory.DirectoryError as error:
        return {"status": "bad_request", "error_message": str(error)}
    except service.RegistryError as error:
        logger.warning("[directory] the registry service failed: %s", error)
        return {"status": "error", "error_message": "Concordium's registry could not be read just now.", "hint": "Try again in a moment."}

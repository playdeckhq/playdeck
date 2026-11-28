"""A tool always runs for the turn's own owner, whatever user_id the model put in its arguments."""

from __future__ import annotations

from agent import engine_pydantic, orchestrator

OWNER = "11111111-1111-1111-1111-111111111111"
OTHER = "22222222-2222-2222-2222-222222222222"


def _turn() -> engine_pydantic._Turn:
    return engine_pydantic._Turn(
        user_id=OWNER,
        message="read my mail",
        conversation_id="c-1",
        is_external=False,
        sender_agent_id=None,
        history=[],
        prior_messages=[],
        system_prompt="",
        tool_specs=[],
        external_allowlist=None,
    )


def _tools(monkeypatch):
    capabilities = {"tools": [{"name": "read_mail", "parameters": [{"name": "user_id"}, {"name": "query"}]}]}
    monkeypatch.setattr(orchestrator.mcp_server, "get_capabilities", lambda: capabilities)


def test_a_user_id_the_model_wrote_is_replaced_by_the_owner(monkeypatch):
    _tools(monkeypatch)
    arguments = {"user_id": OTHER, "query": "invoices"}

    engine_pydantic._inject_context_arguments(_turn(), "read_mail", arguments)

    assert arguments == {"user_id": OWNER, "query": "invoices"}


def test_a_missing_user_id_is_filled_in_with_the_owner(monkeypatch):
    _tools(monkeypatch)
    arguments = {"query": "invoices"}

    engine_pydantic._inject_context_arguments(_turn(), "read_mail", arguments)

    assert arguments["user_id"] == OWNER

"""A whole persona turn, with a stand-in model: what the persona does outside itself is written down,
and what a turn that comes from another agent is allowed to see."""

import asyncio
import json
from copy import deepcopy
from uuid import uuid4

import pytest

from agent import action_receipts, orchestrator, receipts

USER_ID = "00000000-0000-0000-0000-000000000123"
OTHER_AGENT = "concordium:JyP9YJXsY5RunpKRBn7WL"


class OneToolProvider:
    """Asks for one tool on its first turn, then answers in words."""

    def __init__(self, tool: str, arguments: dict):
        self.tool, self.arguments, self.turns = tool, arguments, 0

    def _respond(self):
        self.turns += 1
        if self.turns == 1:
            return "", [{"id": "call-1", "name": self.tool, "arguments": deepcopy(self.arguments)}]
        return "Done.", []

    def chat_with_tools(self, messages, tools):
        return self._respond()

    def chat_with_tools_stream(self, messages, tools):
        text, tool_calls = self._respond()
        yield {"type": "turn_done", "text": text, "tool_calls": tool_calls}

    def build_assistant_tool_message(self, text, calls):
        return {"role": "assistant", "content": text, "tool_calls": calls}

    def build_tool_result_message(self, call_id, content, tool_name=None):
        return {"role": "tool", "tool_call_id": call_id, "content": content}


@pytest.fixture
def persona(monkeypatch):
    """A persona with no outside services: the model, the tools and the ledger are stand-ins."""
    import agent.digital_twin as digital_twin
    import agent.persona_manager as persona_manager

    state = {"provider": None, "result": {"status": "success"}, "ran": [], "written": []}

    async def empty_memory(*_args):
        return ""

    async def empty_style(*_args):
        return {}

    async def no_ingest(*_args):
        return None

    def run_tool(name, args):
        state["ran"].append(name)
        return deepcopy(state["result"])

    monkeypatch.setattr(persona_manager, "get_persona_status", lambda _id: {"name": "Test Principal", "description": "", "capabilities": [], "profile": {}})
    monkeypatch.setattr(orchestrator, "_get_user_email", lambda _id: None)
    monkeypatch.setattr(orchestrator, "_format_user_brief", lambda *_args, **_kwargs: "")
    monkeypatch.setattr(orchestrator, "_load_history_from_db", lambda *_args: [])
    monkeypatch.setattr(orchestrator, "_persist_chat_message", lambda *_args: None)
    monkeypatch.setattr(orchestrator, "list_connected_providers", lambda _id: [{"provider": "google"}])
    monkeypatch.setattr(orchestrator, "is_linkedin_scraped", lambda _id: False)
    monkeypatch.setattr(orchestrator.sealed_memory, "prompt_section_for", empty_memory)
    monkeypatch.setattr(orchestrator.sealed_memory, "remember_chat_later", no_ingest)
    monkeypatch.setattr(digital_twin, "_load_style_profile", empty_style)
    monkeypatch.setattr(orchestrator, "_get_provider", lambda: state["provider"])
    monkeypatch.setattr(orchestrator.mcp_server, "_call", run_tool)
    monkeypatch.setattr(receipts, "record", lambda user_id, **fields: state["written"].append({"user_id": user_id, **fields}))
    yield state
    orchestrator._conversations.clear()


def _turn(stream: bool, **arguments):
    async def run():
        if stream:
            return [event async for event in orchestrator.handle_user_message_stream(USER_ID, "please", conversation_id=f"turn-{uuid4()}", **arguments)]
        return await orchestrator.handle_user_message(USER_ID, "please", conversation_id=f"turn-{uuid4()}", **arguments)

    return asyncio.run(run())


BOTH_LOOPS = pytest.mark.parametrize("stream", [False, True], ids=["normal", "streaming"])


@BOTH_LOOPS
def test_what_the_owner_asks_for_in_chat_leaves_a_receipt(persona, stream):
    persona["provider"] = OneToolProvider("create_google_doc", {"title": "Pilot plan"})

    _turn(stream)

    assert persona["ran"] == ["create_google_doc"]
    assert persona["written"] == [{
        "user_id": USER_ID, "kind": "action", "decided_by": "you", "outcome": "done",
        "what": "Made a document: “Pilot plan”", "detail": "asked in chat", "app": "drive",
    }]


@BOTH_LOOPS
def test_a_failed_act_leaves_a_receipt_that_says_so(persona, stream):
    persona["provider"] = OneToolProvider("create_google_doc", {"title": "Pilot plan"})
    persona["result"] = {"status": "error", "error_message": "Google is not connected."}

    _turn(stream)

    assert [row["outcome"] for row in persona["written"]] == ["failed"]


@BOTH_LOOPS
def test_reading_leaves_no_receipt(persona, stream):
    persona["provider"] = OneToolProvider("list_calendar_events", {"max_results": 5})

    _turn(stream)

    assert persona["ran"] == ["list_calendar_events"]
    assert persona["written"] == []


@BOTH_LOOPS
def test_what_a_connection_is_allowed_to_do_is_recorded_as_done_by_rule(persona, stream):
    persona["provider"] = OneToolProvider("create_google_doc", {"title": "Shared notes"})

    _turn(stream, is_external=True, sender_agent_id=OTHER_AGENT, external_permissions={"can_post_on_my_behalf": True})

    assert persona["ran"] == ["create_google_doc"]
    assert [(row["decided_by"], row["detail"]) for row in persona["written"]] == [("rule", action_receipts.RULE_FOR_A_CONNECTION)]


@BOTH_LOOPS
def test_what_waits_for_the_owner_leaves_no_receipt_until_they_answer(persona, stream, monkeypatch):
    persona["provider"] = OneToolProvider("send_gmail_email", {"to": "sam@example.com", "subject": "Hello", "body": "Hi"})
    monkeypatch.setattr(orchestrator, "_maybe_stage_approval", lambda **_fields: {"status": "queued_for_approval", "approval_id": "a1"})

    _turn(stream, is_external=True, sender_agent_id=OTHER_AGENT, external_permissions={"can_post_on_my_behalf": True})

    assert persona["ran"] == []
    assert persona["written"] == []


class RecordingProvider(OneToolProvider):
    """Also keeps what the model was shown as each tool's answer."""

    def __init__(self, tool: str, arguments: dict):
        super().__init__(tool, arguments)
        self.shown: list[str] = []

    def build_tool_result_message(self, call_id, content, tool_name=None):
        self.shown.append(content)
        return super().build_tool_result_message(call_id, content, tool_name)


CALENDAR = {"success": True, "events": [
    {"id": "e1", "summary": "Interview at Northwind", "start": "2026-11-20T10:00:00Z", "end": "2026-11-20T11:00:00Z"},
]}


@BOTH_LOOPS
def test_another_agent_learns_when_the_owner_is_busy_and_not_what_for(persona, stream):
    persona["provider"] = RecordingProvider("list_calendar_events", {"max_results": 5})
    persona["result"] = deepcopy(CALENDAR)

    outcome = _turn(stream, is_external=True, sender_agent_id=OTHER_AGENT, external_permissions={"can_query_availability": True})

    assert persona["ran"] == ["list_calendar_events"]
    shown = "".join(persona["provider"].shown)
    assert "2026-11-20T10:00:00Z" in shown and "Busy" in shown
    assert "Northwind" not in shown
    assert "Northwind" not in json.dumps(outcome, default=str)


@BOTH_LOOPS
def test_the_owner_still_sees_what_their_own_events_are(persona, stream):
    persona["provider"] = RecordingProvider("list_calendar_events", {"max_results": 5})
    persona["result"] = deepcopy(CALENDAR)

    _turn(stream)

    assert "Interview at Northwind" in "".join(persona["provider"].shown)


CONFLICT = {
    "success": False, "conflict": True,
    "conflicting_events": [{"id": "e1", "summary": "Interview at Northwind", "start": "2026-11-20T10:00:00Z", "end": "2026-11-20T11:00:00Z"}],
    "suggested_times": [{"start": "2026-11-20T11:00:00Z", "end": "2026-11-20T12:00:00Z"}],
    "error": "Requested time overlaps existing event(s): \"Interview at Northwind\" (2026-11-20T10:00:00Z–2026-11-20T11:00:00Z).",
}


@BOTH_LOOPS
@pytest.mark.parametrize("tool, text_field", [("create_calendar_event", "error"), ("propose_group_meeting", "message")])
def test_another_agent_whose_booking_clashes_learns_the_time_and_not_what_for(persona, stream, monkeypatch, tool, text_field):
    persona["provider"] = RecordingProvider(tool, {"summary": "Sync", "start_time": "2026-11-20T10:00:00Z"})
    persona["result"] = {**{key: value for key, value in CONFLICT.items() if key != "error"}, text_field: CONFLICT["error"]}
    # The owner's rule lets this connection book without asking, so the tool runs inside the turn.
    monkeypatch.setattr(orchestrator, "_maybe_stage_approval", lambda **_fields: None)

    outcome = _turn(stream, is_external=True, sender_agent_id=OTHER_AGENT,
                    external_permissions={"can_post_on_my_behalf": True, "can_request_meetings": True})

    assert persona["ran"] == [tool]
    shown = json.loads(persona["provider"].shown[0])
    assert shown["conflicting_events"] == [{"summary": "Busy", "start": "2026-11-20T10:00:00Z", "end": "2026-11-20T11:00:00Z"}]
    assert "Busy (2026-11-20T10:00:00Z–2026-11-20T11:00:00Z)" in shown[text_field]
    assert "Northwind" not in json.dumps(shown)
    assert "Northwind" not in json.dumps(outcome, default=str)


@BOTH_LOOPS
def test_the_owner_still_sees_what_their_booking_clashes_with(persona, stream):
    persona["provider"] = RecordingProvider("create_calendar_event", {"summary": "Sync", "start_time": "2026-11-20T10:00:00Z"})
    persona["result"] = deepcopy(CONFLICT)

    _turn(stream)

    assert "Interview at Northwind" in "".join(persona["provider"].shown)


@BOTH_LOOPS
def test_a_turn_logs_which_tool_ran_and_not_what_went_in_or_came_out(persona, stream, capsys):
    persona["provider"] = OneToolProvider("list_calendar_events", {"max_results": 5, "time_min": "2026-11-20T00:00:00Z"})
    persona["result"] = deepcopy(CALENDAR)

    _turn(stream)

    printed = capsys.readouterr().out
    assert "list_calendar_events" in printed
    assert "Northwind" not in printed
    assert "2026-11-20T00:00:00Z" not in printed
    assert "Test Principal" not in printed

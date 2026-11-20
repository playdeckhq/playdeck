"""What a persona does without stopping to ask is written down, and only that."""

import pytest

from agent import action_receipts, receipts

USER = "3c000ac7-9ca4-493c-8d8e-89cdc5d45b60"


@pytest.fixture
def written(monkeypatch):
    """Collects what would be written to the ledger."""
    rows: list[dict] = []
    monkeypatch.setattr(receipts, "record", lambda user_id, **fields: rows.append({"user_id": user_id, **fields}))
    return rows


def test_what_the_owner_asked_for_in_chat_is_their_decision(written):
    action_receipts.record(USER, "send_gmail_email", {"to": "sam@example.com", "subject": "Notes from Tuesday", "body": "private"}, {"status": "success"}, True)
    assert written == [{
        "user_id": USER,
        "kind": "action",
        "decided_by": "you",
        "outcome": "done",
        "what": "Sent an email to sam@example.com: “Notes from Tuesday”",
        "detail": "asked in chat",
        "app": "gmail",
    }]


def test_what_another_agent_asked_for_is_by_the_owners_rule_for_that_connection(written):
    action_receipts.record(USER, "create_google_doc", {"title": "Pilot plan"}, {"document_id": "d1"}, False)
    assert (written[0]["decided_by"], written[0]["detail"], written[0]["app"]) == ("rule", action_receipts.RULE_FOR_A_CONNECTION, "drive")
    assert written[0]["what"] == "Made a document: “Pilot plan”"


def test_an_act_that_failed_is_written_down_as_failed(written):
    action_receipts.record(USER, "create_calendar_event", {"summary": "Pricing call"}, {"error": "Google is not connected."}, True)
    assert (written[0]["outcome"], written[0]["what"]) == ("failed", "Put “Pricing call” on your calendar")


@pytest.mark.parametrize("tool", ["search_gmail_emails", "list_calendar_events", "read_google_doc", "add_todo", "remember_this", "find_concordium_agent", "get_current_time"])
def test_reading_and_notes_leave_no_receipt(written, tool):
    assert not action_receipts.acts_outside(tool)
    action_receipts.record(USER, tool, {"query": "anything"}, {"status": "success"}, True)
    assert written == []


def test_a_payment_is_left_to_the_code_that_knows_the_amount(written):
    action_receipts.record(USER, "buy_from_agent_service", {"url": "https://example.com/paid"}, {"status": "paid"}, True)
    assert written == []


def test_the_body_of_a_message_never_goes_into_a_receipt(written):
    action_receipts.record(USER, "send_gmail_email", {"to": "sam@example.com", "subject": "Hello", "body": "the secret plan"}, {}, True)
    action_receipts.record(USER, "post_to_linkedin", {"text": "the secret plan"}, {}, True)
    action_receipts.record(USER, "message_playdeck_agent", {"target_agent_id": "concordium:JyP9", "message": "the secret plan"}, {}, True)
    action_receipts.record(USER, "publish_page", {"title": "Notes", "content": "the secret plan"}, {}, True)
    assert len(written) == 4
    assert not any("secret" in row["what"] for row in written)


def test_missing_and_odd_arguments_still_make_a_sentence(written):
    action_receipts.record(USER, "send_gmail_email", {}, {}, True)
    action_receipts.record(USER, "create_calendar_event", {"summary": None}, {}, True)
    action_receipts.record(USER, "create_notion_page", {"title": {"not": "text"}}, {}, True)
    action_receipts.record(USER, "create_google_doc", {"title": "  Spread   over\nlines  "}, {}, True)
    action_receipts.record(USER, "create_google_doc", None, {}, True)
    assert [row["what"] for row in written] == [
        "Sent an email to someone: no subject",
        "Put an event on your calendar",
        "Made a Notion page: no title",
        "Made a document: “Spread over lines”",
        "Made a document: no title",
    ]


def test_a_long_title_is_cut(written):
    action_receipts.record(USER, "publish_page", {"title": "x" * 500}, {}, True)
    assert len(written[0]["what"]) < 120 and written[0]["what"].endswith("…”")


def test_every_listed_tool_is_one_the_persona_really_has():
    from mcp.server import mcp_server

    registered = set(mcp_server.tools)
    # These two are named by the approval list and belong to an app that is not connected yet.
    not_registered_yet = {"post_tweet", "send_twitter_dm"}
    assert set(action_receipts._ACTS) - not_registered_yet <= registered


# ── Meetings the owner handles themselves in the app ─────────────────


def test_a_meeting_the_owner_proposes_by_hand_is_their_own_act(written):
    action_receipts.record_meeting_proposed(USER, "Pilot intro", "Jordan Reed")
    assert written == [{
        "user_id": USER, "kind": "action", "decided_by": "you", "outcome": "done",
        "what": "Proposed “Pilot intro” with Jordan Reed", "detail": action_receipts.IN_THE_APP, "app": "calendar",
    }]


@pytest.mark.parametrize(
    ("action", "booking_failed", "what", "outcome"),
    [
        ("accept", False, "Accepted “Pilot intro” with Jordan Reed", "done"),
        ("accept", True, "Accepted “Pilot intro” with Jordan Reed", "failed"),
        ("decline", False, "Declined “Pilot intro” with Jordan Reed", "declined"),
        ("counter", False, "Proposed another time for “Pilot intro” with Jordan Reed", "done"),
        ("cancel", False, "Cancelled “Pilot intro” with Jordan Reed", "done"),
    ],
)
def test_each_answer_to_a_meeting_has_its_own_words(written, action, booking_failed, what, outcome):
    action_receipts.record_meeting_answer(USER, action, "Pilot intro", "Jordan Reed", booking_failed)
    assert [(row["what"], row["outcome"], row["decided_by"]) for row in written] == [(what, outcome, "you")]


def test_an_answer_nobody_can_give_writes_nothing(written):
    action_receipts.record_meeting_answer(USER, "postpone", "Pilot intro", "Jordan Reed", False)
    assert written == []


def test_the_proposer_is_told_their_meeting_is_now_on_their_calendar(written):
    action_receipts.record_meeting_booked(USER, "Pilot intro", "Jordan Reed")
    assert written[0]["what"] == "Put “Pilot intro” with Jordan Reed on your calendar"
    assert written[0]["detail"] == "proposed it, and Jordan Reed accepted"
    assert (written[0]["decided_by"], written[0]["app"]) == ("you", "calendar")


def test_a_meeting_with_no_title_still_makes_a_sentence(written):
    action_receipts.record_meeting_answer(USER, "accept", None, "", False)
    assert written[0]["what"] == "Accepted a meeting with someone"


def test_a_receipt_that_cannot_be_prepared_never_breaks_the_act(written, caplog):
    def cannot_look_up_the_name() -> None:
        raise KeyError("initiator_user_id")

    action_receipts.after_the_fact(cannot_look_up_the_name, "a meeting answered in the app")

    assert written == []
    assert "no receipt written for a meeting answered in the app" in caplog.text


def test_the_chat_is_told_a_receipt_exists_only_when_one_was_written(monkeypatch):
    # given a ledger that takes the first receipt and fails on the next
    answers = iter([{"hash": "abc"}, None])
    monkeypatch.setattr(receipts, "record", lambda user_id, **fields: next(answers))
    sent = action_receipts.record(USER, "send_gmail_email", {"to": "sam@example.com"}, {"status": "success"}, True)
    lost = action_receipts.record(USER, "send_gmail_email", {"to": "sam@example.com"}, {"status": "success"}, True)
    # when a tool that leaves no receipt runs
    read = action_receipts.record(USER, "list_calendar_events", {}, {"status": "success"}, True)
    # then only the first says a receipt is there
    assert (sent, lost, read) == (True, False, False)


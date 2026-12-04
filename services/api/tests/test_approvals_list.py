"""What the owner's browser is given for a waiting approval."""

from api import approvals

STAGED_MAIL = {
    "id": "a-1",
    "tool_name": "send_agent_mail",
    "status": "pending",
    "summary": "Send a mail to sam@example.com",
    "tool_args": {"user_id": "u-1", "to": "sam@example.com", "subject": "Hello", "body": "I am online.", "release_key": "k" * 43},
}


def test_the_release_key_stays_on_the_server():
    shown = approvals.shown_to_owner(STAGED_MAIL)
    assert "release_key" not in shown["tool_args"]
    assert shown["tool_args"] == {"user_id": "u-1", "to": "sam@example.com", "subject": "Hello", "body": "I am online."}
    assert {key: value for key, value in shown.items() if key != "tool_args"} == {
        key: value for key, value in STAGED_MAIL.items() if key != "tool_args"
    }


def test_the_stored_row_is_not_changed():
    approvals.shown_to_owner(STAGED_MAIL)
    assert STAGED_MAIL["tool_args"]["release_key"] == "k" * 43


def test_an_approval_with_nothing_to_hold_back_goes_out_as_stored():
    meeting = {"id": "a-2", "tool_name": "propose_meeting", "tool_args": {"title": "Coffee", "start_time": "2026-12-08T10:00:00Z"}}
    assert approvals.shown_to_owner(meeting) is meeting
    assert approvals.shown_to_owner({"id": "a-3", "tool_args": None}) == {"id": "a-3", "tool_args": None}

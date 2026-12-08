"""The public card says "verified owner" only for a persona whose Concordium registration is complete."""

from __future__ import annotations

import pytest

from agent.concordium import registration
from api import persona as persona_api

BADGE = "JyP9YKdMU6vqcwZE7jxPm"
ACCOUNT = "3fNm7dtiExampleOwnerAccount"


def _record(status: str) -> dict:
    return {"status": status, "badge": BADGE, "owner_account": ACCOUNT, "network": "testnet"}


@pytest.mark.parametrize(
    ("record", "verified", "switched_off", "badge"),
    [
        (None, False, False, None),
        (_record("key_bound"), False, False, None),
        (_record("registered"), False, False, None),
        (_record("pinned"), True, False, BADGE),
        (_record("revoked"), False, True, BADGE),
    ],
)
def test_owner_is_verified_only_when_the_registration_is_complete(monkeypatch, record, verified, switched_off, badge):
    # given what the API last read from the chain for this persona
    monkeypatch.setattr(registration, "load_record", lambda _user_id: record)
    # when the public card asks who stands behind it
    owner = persona_api._public_owner("user-1")
    # then it claims a verified owner only for a complete registration, and names the badge only then
    assert (owner["verified"], owner["switched_off"], owner["badge"]) == (verified, switched_off, badge)


def test_a_record_that_cannot_be_read_claims_nothing(monkeypatch):
    # given the record store fails
    def broken(_user_id):
        raise RuntimeError("database is away")

    monkeypatch.setattr(registration, "load_record", broken)
    # when the public card asks
    owner = persona_api._public_owner("user-1")
    # then nothing is claimed
    assert owner["verified"] is False and owner["badge"] is None and owner["account"] is None


def _persona(visibility: dict) -> dict:
    return {
        "deployed": True,
        "name": "Dana Park",
        "agent_id": "agent-1",
        "agent_handle": "dana",
        "description": "Builds bridges.",
        "capabilities": [],
        "profile": {
            "title": "Engineer",
            "organization": "Span",
            "location": "Oslo",
            "avatar_url": "https://example.test/a.png",
            "visibility": visibility,
        },
    }


@pytest.mark.parametrize(
    ("visibility", "shown"),
    [({}, True), ({"publicProfile": True}, True), ({"publicProfile": False}, False)],
)
def test_the_card_carries_title_and_bio_only_while_the_owner_shows_them(monkeypatch, visibility, shown):
    # given a persona whose owner set the "title and bio" switch
    monkeypatch.setattr(persona_api, "get_persona_status", lambda _user_id: _persona(visibility))
    monkeypatch.setattr(registration, "load_record", lambda _user_id: None)
    # when anyone opens the public card
    card = persona_api.persona_public_card("user-1")
    # then the name is always there, and the rest only while the switch is on
    assert card["name"] == "Dana Park"
    about = (card["description"], card["title"], card["organization"], card["location"])
    assert about == (("Builds bridges.", "Engineer", "Span", "Oslo") if shown else ("", None, None, None))


@pytest.mark.parametrize(("stored", "shown"), [(None, None), ("beach", "beach"), ("gone-style", None), (7, None)])
def test_the_card_names_only_a_style_the_app_still_ships(monkeypatch, stored, shown):
    # given a persona whose profile holds some card style, or none
    persona = _persona({})
    persona["profile"]["card_style"] = stored
    monkeypatch.setattr(persona_api, "get_persona_status", lambda _user_id: persona)
    monkeypatch.setattr(registration, "load_record", lambda _user_id: None)
    # when anyone opens the public card
    card = persona_api.persona_public_card("user-1")
    # then it carries the style only when it is one of the shipped paintings
    assert card["card_style"] == shown

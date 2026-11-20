"""Errors the app shows people are written for them: no exception text from inside the server."""

from __future__ import annotations


import pytest
from fastapi import HTTPException

from api import persona as persona_api
from api.guards import Caller


def test_a_playbook_that_did_not_save_says_so_and_keeps_its_own_status(monkeypatch):
    # given a save that reports it did not go through
    monkeypatch.setattr(persona_api, "save_brief_content", lambda _user_id, _content: {"success": False})
    # when the owner saves
    with pytest.raises(HTTPException) as raised:
        persona_api.save_brief("u1", persona_api.BriefSave(content="x"), Caller(user_id="u1"))
    # then the answer is the save's own, not a server error
    assert raised.value.status_code == 502
    assert raised.value.detail == "Your playbook did not save."


def test_a_crash_while_saving_the_profile_does_not_reach_the_page(monkeypatch):
    # given a profile save that breaks with a database message
    def broken(_user_id, _updates):
        raise RuntimeError('relation "persona_agents" violates constraint persona_agents_pkey')

    monkeypatch.setattr(persona_api, "update_persona_profile", broken)
    # when the owner saves their changes
    with pytest.raises(HTTPException) as raised:
        persona_api.update_profile("u1", persona_api.PersonaProfileUpdate(name="Dana"), Caller(user_id="u1"))
    # then the page gets plain words and nothing of the database
    assert raised.value.status_code == 500
    assert raised.value.detail == "Your changes did not save. Try again in a minute."

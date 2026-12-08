"""The owner picks their public card's painting; other profile saves never undo the pick."""

from __future__ import annotations

import pytest

from agent import agent_face, card_style, persona_manager


class _Table:
    def __init__(self, rows: list[dict]):
        self.rows = rows
        self._patch = None
        self._filters: list = []

    def select(self, *_columns):
        return self

    def update(self, patch):
        self._patch = patch
        return self

    def eq(self, column, value):
        self._filters.append((column, value))
        return self

    def limit(self, _n):
        return self

    def execute(self):
        hits = [row for row in self.rows if all(row.get(c) == v for c, v in self._filters)]
        self._filters = []
        if self._patch is not None:
            for row in hits:
                row.update(self._patch)
            self._patch = None
        return type("Result", (), {"data": hits})()


class _Db:
    def __init__(self, rows):
        self.persona_agents = _Table(rows)

    def table(self, name):
        assert name == "persona_agents"
        return self.persona_agents


@pytest.fixture
def db(monkeypatch):
    rows = [{"user_id": "u1", "active": True, "name": "Dana", "profile": {"title": "Engineer"}}]
    fake = _Db(rows)
    monkeypatch.setattr(card_style.config, "get_supabase", lambda: fake)
    monkeypatch.setattr(agent_face.config, "get_supabase", lambda: fake)
    monkeypatch.setattr(persona_manager, "_supabase", lambda: fake, raising=False)
    return rows


def test_saving_a_shipped_style_keeps_the_rest_of_the_profile(db):
    # when the owner picks the beach painting
    assert card_style.save("u1", "beach") == "beach"
    # then the profile holds it beside what was there
    assert db[0]["profile"] == {"title": "Engineer", "card_style": "beach"}


def test_an_unknown_style_is_refused_and_nothing_is_written(db):
    with pytest.raises(ValueError):
        card_style.save("u1", "neon")
    assert "card_style" not in db[0]["profile"]


def test_no_persona_means_nothing_to_style(db):
    with pytest.raises(card_style.NoPersona):
        card_style.save("someone-else", "beach")


def test_a_profile_save_from_an_older_page_keeps_the_pick():
    # given the card style is one of the keys only its own writer may change
    assert card_style.PROFILE_KEY in persona_manager._SERVER_OWNED_PROFILE_KEYS


@pytest.mark.parametrize(("stored", "clean"), [("valley", "valley"), ("neon", None), (None, None), (["beach"], None)])
def test_clean_keeps_only_shipped_styles(stored, clean):
    assert card_style.clean(stored) == clean


def test_the_agent_gets_its_own_picture_beside_the_profile(db):
    # when the owner picks the third bust for their agent
    assert agent_face.save("u1", "agent-3") == "agent-3"
    # then it sits beside the owner's profile, which stays as it was
    assert db[0]["profile"] == {"title": "Engineer", "agent_face": "agent-3"}


def test_an_unknown_agent_picture_is_refused(db):
    with pytest.raises(ValueError):
        agent_face.save("u1", "https://example.com/me.png")
    assert "agent_face" not in db[0]["profile"]


def test_the_agent_picture_is_server_owned():
    assert agent_face.PROFILE_KEY in persona_manager._SERVER_OWNED_PROFILE_KEYS


@pytest.mark.parametrize(("stored", "clean"), [("agent-8", "agent-8"), ("agent-9", None), (None, None), (3, None)])
def test_clean_keeps_only_shipped_agent_pictures(stored, clean):
    assert agent_face.clean(stored) == clean

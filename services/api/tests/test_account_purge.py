"""Deleting an account: the persona's long-term memory goes first, or nothing goes at all."""

import asyncio
from unittest.mock import AsyncMock, MagicMock

import pytest
from fastapi import HTTPException

import config
from agent import persona_manager
from api import persona as persona_api
from api.guards import Caller
from services import google_revoke

USER = "3c000ac7-9ca4-493c-8d8e-89cdc5d45b60"


def test_erasing_deletes_every_sealed_memory_row_of_the_user(monkeypatch):
    database = MagicMock()
    monkeypatch.setattr(persona_manager, "_get_supabase", lambda: database)

    persona_manager.erase_sealed_memory(USER)

    # Memory rows, the lessons learned from them, and the vault-sealed key that opens them.
    assert [call.args for call in database.table.call_args_list] == [
        ("persona_memory_vectors",),
        ("persona_lessons",),
        ("persona_memory_keys",),
    ]
    assert all(call.args == ("user_id", USER) for call in database.table.return_value.delete.return_value.eq.call_args_list)
    # Every collection Mem0 keeps: no collection filter after the owner's.
    database.table.return_value.delete.return_value.eq.return_value.eq.assert_not_called()
    assert database.table.return_value.delete.return_value.eq.return_value.execute.call_count == 3


def test_rows_are_erased_without_a_seal_key(monkeypatch):
    database = MagicMock()
    monkeypatch.setattr(persona_manager, "_get_supabase", lambda: database)
    monkeypatch.setattr(config, "MEMORY_SEAL_KEY", "")

    persona_manager.erase_sealed_memory(USER)

    assert database.table.return_value.delete.return_value.eq.return_value.execute.call_count == 3


def test_a_database_that_does_not_take_the_delete_is_an_error(monkeypatch):
    database = MagicMock()
    database.table.return_value.delete.return_value.eq.return_value.execute.side_effect = ConnectionError("down")
    monkeypatch.setattr(persona_manager, "_get_supabase", lambda: database)

    with pytest.raises(persona_manager.MemoryEraseError):
        persona_manager.erase_sealed_memory(USER)


def _database(monkeypatch) -> MagicMock:
    database = MagicMock()
    # No persona row: the purge skips the registry and conversation steps.
    database.table.return_value.select.return_value.eq.return_value.execute.return_value.data = []
    monkeypatch.setattr(persona_manager, "_get_supabase", lambda: database)
    # No Google connection to revoke; tests/test_google_data_handling.py covers revocation.
    monkeypatch.setattr(google_revoke, "revoke_google_access", lambda user_id: "not_connected")
    return database


def test_nothing_is_deleted_when_the_memory_could_not_be_erased(monkeypatch):
    database = _database(monkeypatch)
    tables: list[str] = []

    def table(name):
        tables.append(name)
        if name == "persona_memory_vectors":
            raise ConnectionError("down")
        return MagicMock()

    database.table.side_effect = table

    with pytest.raises(persona_manager.MemoryEraseError):
        asyncio.run(persona_manager.purge_user_account(USER))

    assert tables == ["persona_memory_vectors"]
    database.auth.admin.delete_user.assert_not_called()


def test_the_memory_is_erased_before_the_account_is(monkeypatch):
    database = _database(monkeypatch)
    order: list[str] = []
    monkeypatch.setattr(persona_manager, "erase_sealed_memory", lambda user_id: order.append("memory"))
    database.auth.admin.delete_user.side_effect = lambda user_id: order.append("account")

    result = asyncio.run(persona_manager.purge_user_account(USER))

    assert order == ["memory", "account"]
    assert result["steps"][0] == "long-term memory erased"
    assert result["warnings"] == []


def test_the_owner_is_told_plainly_that_nothing_was_deleted(monkeypatch):
    monkeypatch.setattr(persona_api, "purge_user_account", AsyncMock(side_effect=persona_manager.MemoryEraseError("down")))

    with pytest.raises(HTTPException) as raised:
        asyncio.run(persona_api.purge_account(USER, caller=Caller(user_id=USER)))

    assert raised.value.status_code == 502
    assert "nothing was deleted" in raised.value.detail

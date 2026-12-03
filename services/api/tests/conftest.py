"""
Pytest config — adds `backend/` to sys.path so the tests can import
modules like `mcp.tools.brief` and `api.telegram` exactly the way the
running backend does, and silences a couple of noisy loggers.
"""

from __future__ import annotations

import logging
import os
import sys
from pathlib import Path

_BACKEND_ROOT = Path(__file__).resolve().parent.parent
if str(_BACKEND_ROOT) not in sys.path:
    sys.path.insert(0, str(_BACKEND_ROOT))

# Set a placeholder token so any code path that checks for emptiness
# (e.g. `if not TELEGRAM_BOT_TOKEN: log warning`) doesn't spam.
os.environ.setdefault("TELEGRAM_BOT_TOKEN", "TEST_TOKEN")

# The tests call a persona's agent endpoints directly, with no gateway in front. A gate key in a
# developer's .env would make every such call a 401, so the tests run with the gate off. An
# empty value set here wins over the .env file, which never overrides a variable that is set.
os.environ["CONCORDIUM_GATE_KEY"] = ""
# Likewise no agents' body: with a body address in a developer's .env, every refresh that sees a
# revoke would call it. The tests about the body set their own.
os.environ["AGENTS_BODY_URL"] = ""
# A developer's .env must never make tests read BNB Chain: with no ledger address the Agent ID lane is off.
os.environ["AGENTID_LEDGER_ADDRESS"] = ""

logging.getLogger("httpx").setLevel(logging.WARNING)
logging.getLogger("urllib3").setLevel(logging.WARNING)

import pytest  # noqa: E402


@pytest.fixture(autouse=True)
def _personas_have_no_badge(monkeypatch):
    """Outgoing agent calls are unsigned in tests, unless a test gives a persona a badge.

    Signing looks the persona's badge up in the database. The tests that send messages stand
    in for the database in their own ways and know nothing of that table, so the lookup is
    answered here: no badge, as for any persona its owner has not verified yet.
    """
    monkeypatch.setattr("agent.concordium.request_proof.for_persona", lambda _user_id: None)


@pytest.fixture(autouse=True)
def _no_receipts(monkeypatch):
    """Nothing writes a receipt in tests, unless a test is about receipts.

    Approving something or connecting an app writes a receipt as a side effect. The tests of
    those flows stand in for the database in their own ways and know nothing of the receipts
    table, so the side effect is switched off here. tests/test_receipts.py calls the real
    functions, which it takes before this fixture runs.
    """
    monkeypatch.setattr("agent.receipts.record", lambda *_args, **_kwargs: None)

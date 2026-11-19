"""
Where the repository's helper scripts are, when this API runs from the repository.

Two things on a developer's machine are done by small Node scripts in the repository's `scripts`
folder: signing a registration with a test key, and paying with one. A hosted API is only the
`services/api` folder (see infra/host/api.Dockerfile), so the scripts are not there, and the
features that need them report themselves unavailable.
"""

from __future__ import annotations

from pathlib import Path

# services/api/agent/concordium/local_scripts.py is this many folders below the repository root.
_DEPTH_BELOW_ROOT = 4


def script(name: str) -> Path | None:
    """The script with this file name, or None when it is not there."""
    parents = Path(__file__).resolve().parents
    # Outside the repository the file sits too near the root of the disk to have that many parents.
    if len(parents) <= _DEPTH_BELOW_ROOT:
        return None
    found = parents[_DEPTH_BELOW_ROOT] / "scripts" / name
    return found if found.is_file() else None

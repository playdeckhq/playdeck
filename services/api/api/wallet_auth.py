"""
Signing in with a Concordium wallet.

  GET  /api/auth/wallet/config     whether this server can sign people in this way, and on which network
  POST /api/auth/wallet/challenge  a message for the wallet to sign
  POST /api/auth/wallet/verify     the signed message back, in exchange for a one-time sign-in token
  POST /api/auth/wallet/dev-sign   local development: the test key signs in place of a wallet

All four are open to anyone, because whoever calls them is not signed in yet. What keeps them
honest is in agent/concordium/wallet_signin.py: the message is written here, it works once, and
the signature is checked against the account's keys on Concordium.
"""

from __future__ import annotations

import asyncio
import ipaddress
import logging

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field

import config
from agent.concordium import wallet_signin
from api.guards import public
from api.public_search import _rate_limited
from services.user_meta import client_ip_from_request

router = APIRouter()
logger = logging.getLogger(__name__)

# One person signing in asks for one message and sends one signature back. This leaves room for
# several tries and for a few people behind one address, and stops a caller that only wants to
# fill the table of messages or have the chain read on its behalf.
_WINDOW_SECONDS = 60.0
_MAX_PER_WINDOW = 20
_challenge_hits: dict[str, tuple[float, int]] = {}
_verify_hits: dict[str, tuple[float, int]] = {}


class ChallengeRequest(BaseModel):
    # A Concordium account address is 50 characters. The cap only keeps nonsense short.
    account: str = Field(..., max_length=64)


class VerifyRequest(BaseModel):
    nonce: str = Field(..., max_length=64)
    # As the wallet hands it back: credential number, then key number, then the signature in hex.
    signature: dict


class DevSignRequest(BaseModel):
    nonce: str = Field(..., max_length=64)


def _slow_down(request: Request, hits: dict) -> None:
    if _rate_limited(client_ip_from_request(request) or "unknown", hits, _WINDOW_SECONDS, _MAX_PER_WINDOW):
        raise HTTPException(status_code=429, detail="Too many sign-in attempts. Wait a minute, then try again.")


def _on_this_machine(request: Request) -> bool:
    """
    True when the caller connected from this machine itself. Read from the connection, never from
    a header: behind a proxy the caller is the proxy, which is not this machine, and that is the
    point. The test key must not sign for anyone who reaches a hosted server.
    """
    host = request.client.host if request.client else ""
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def _dev_account(request: Request) -> str | None:
    return wallet_signin.dev_account() if _on_this_machine(request) else None


async def _run(action, *arguments):
    """Run one blocking step off the event loop, and turn its failures into HTTP answers."""
    try:
        return await asyncio.to_thread(action, *arguments)
    except wallet_signin.WalletSignInError as error:
        raise HTTPException(status_code=error.status, detail=str(error)) from error
    except wallet_signin.WalletSignInUnavailable as error:
        logger.warning("[wallet-signin] cannot check a signature: %s", error)
        raise HTTPException(
            status_code=503, detail="Concordium could not be asked just now, so nobody was signed in. Try again in a moment."
        ) from error


@router.get("/config")
@public
def wallet_config(request: Request):
    """What the sign-in page needs to know before it offers the wallet."""
    return {
        "available": wallet_signin.available(),
        "network": config.CONCORDIUM_NETWORK,
        # Set only on a developer's own machine with a test key, so the page can offer it there.
        "dev_account": _dev_account(request),
    }


@router.post("/challenge")
@public
async def wallet_challenge(body: ChallengeRequest, request: Request):
    """A message for the account's wallet to sign. It works once and for five minutes."""
    _slow_down(request, _challenge_hits)
    return await _run(wallet_signin.challenge, body.account.strip())


@router.post("/verify")
@public
async def wallet_verify(body: VerifyRequest, request: Request):
    """
    The wallet's signature on a message from /challenge. When it is the account's, the answer is
    a one-time token the browser exchanges with Supabase for a session.
    """
    _slow_down(request, _verify_hits)
    return await _run(wallet_signin.sign_in, body.nonce, body.signature)


@router.post("/dev-sign")
@public
async def wallet_dev_sign(body: DevSignRequest, request: Request):
    """
    Local development only: the test key's signature on a message from /challenge, so the whole
    sign-in can be run on a machine with no wallet. The signature then goes to /verify like any
    other. Away from the developer's own machine this address does not exist.
    """
    if _dev_account(request) is None:
        raise HTTPException(status_code=404, detail="Not found.")
    return {"signature": await _run(wallet_signin.dev_signature, body.nonce)}

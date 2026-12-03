"""
The Agent ID lane on BNB Chain: a holder of an Agent ID vouches for this agent's own key
(BUILD-PLAN-COMPUTER.md section 6).

The agent's key is the secp256k1 key it already signs with (agent/concordium/keys.py). The holder does the vouching
themselves, with one call to PlaydeckLedger (contracts/src/PlaydeckLedger.sol),

    bind(key, deadline, signature)

sent from the address that holds the Agent ID. The contract makes the caller the owner, and only when the key signed
the EIP-712 statement Bind(owner, key, nonce, deadline) naming that caller. So this module does two things:

  bind_request  signs that statement with the agent's key for the holder the owner names, and hands back the finished
                calldata for the holder's own agent to send from the holder's own wallet. Playdeck never connects to
                that wallet, keeps no session with it, sends nothing and stores nothing about the holder.
  is_bound      reads isVerified(key): true while a holder stands behind the key and still holds the credential.
                Any failure reads as false.

What rests on the chain: that the key is bound, and that its owner holds the credential the ledger was deployed with.
What Playdeck asserts: which ledger, chain and endpoint it reads (AGENTID_* in config.py). With AGENTID_LEDGER_ADDRESS
empty the lane is off.
"""

from __future__ import annotations

import functools
import logging
import re
import threading
import time
from dataclasses import dataclass, field
from typing import Any

import eth_abi
import httpx
from eth_abi.exceptions import DecodingError
from eth_utils import is_checksum_address, keccak, to_checksum_address

import config
from agent.concordium import registration
from agent.concordium.keys import PersonaKey

logger = logging.getLogger(__name__)

BNB_CHAIN = 56
BNB_TEST_NETWORK = 97
# "SPACE ID Agent ID" (symbol AI), the ERC-721 the Agent ID Hackathon names. It exists on chain 56 only; on the test
# network the ledger asks for a stand-in (contracts/src/TestOwnerId.sol) instead.
AGENT_ID_CONTRACT = "0x60B9262456dE011F7d15a54CdD8c48bAaa8B022F"

# The holder has to read the sentence, maybe switch Developer Mode on in their wallet app, paste the sentence into
# their agent and say yes to its preview: minutes, not seconds. Half an hour leaves room for that, and a signed call
# the owner no longer wants (a mistyped holder, a change of mind) stops working the same afternoon. The signature
# names the holder as the only possible sender, so a copy in anyone else's hands is useless to them either way.
BIND_DEADLINE_SECONDS = 30 * 60
# httpx applies this to each step of a request (connect, send, read), as the gateway's lane does for one read.
READ_TIMEOUT_SECONDS = 5.0
# A binding is trusted this long without asking again. It is also how long a release can take to bite here.
BOUND_TTL_SECONDS = 30.0
# "Not bound", and a read that failed, are remembered for less: a holder who has just bound should not wait, and five
# seconds still keeps one unbound agent, or an endpoint that is down, from costing a read on every check.
UNBOUND_TTL_SECONDS = 5.0
# What an endpoint showed about itself (its chain, and the credential the ledger asks for) cannot change for a ledger,
# which is immutable. This only notices an endpoint that was swapped behind the same address.
ENDPOINT_TTL_SECONDS = 600.0
# Above this many agents the remembered answers are dropped. They would be asked again anyway.
_REMEMBERED_AGENTS = 10_000

# Matches an Ethereum-style address and nothing around it: "0x", then exactly 40 hexadecimal characters (20 bytes).
_ADDRESS = re.compile(r"0x[0-9a-fA-F]{40}")

# EIP-712, exactly as PlaydeckLedger hashes it: the domain is EIP712Domain(name, version, chainId,
# verifyingContract) with name "PlaydeckLedger" and version "1", and BIND_TYPEHASH is
# keccak256("Bind(address owner,address key,uint256 nonce,uint256 deadline)").
_DOMAIN_NAME = "PlaydeckLedger"
_DOMAIN_VERSION = "1"
_BIND_TYPES: dict[str, list[dict[str, str]]] = {
    "EIP712Domain": [
        {"name": "name", "type": "string"},
        {"name": "version", "type": "string"},
        {"name": "chainId", "type": "uint256"},
        {"name": "verifyingContract", "type": "address"},
    ],
    "Bind": [
        {"name": "owner", "type": "address"},
        {"name": "key", "type": "address"},
        {"name": "nonce", "type": "uint256"},
        {"name": "deadline", "type": "uint256"},
    ],
}


def _selector(signature: str) -> bytes:
    """The first four bytes of keccak256 of a function's signature: how a call names the function it calls."""
    return keccak(text=signature)[:4]


_BIND = _selector("bind(address,uint256,bytes)")
_NONCES = _selector("nonces(address)")
_OWNER_OF = _selector("ownerOf(address)")
_IS_VERIFIED = _selector("isVerified(address)")
_CREDENTIAL = _selector("CREDENTIAL()")


class AgentIdError(RuntimeError):
    """A bind request that cannot be made, said in words the owner can act on. `status` is the HTTP answer."""

    status = 409


class LaneOff(AgentIdError):
    status = 503


class BadHolderAddress(AgentIdError):
    status = 422


class NoAgent(AgentIdError):
    status = 404


class AlreadyBound(AgentIdError):
    status = 409


class LedgerUnreadable(AgentIdError):
    """The ledger could not be read, or could not be trusted. `reason` is for the log; the message is for the owner."""

    status = 502

    def __init__(self, reason: str):
        super().__init__("BNB Chain could not be read just now. Try again in a few minutes.")
        self.reason = reason


@dataclass(frozen=True)
class Lane:
    """The ledger this server reads, where, and through which endpoint."""

    ledger: str
    chain_id: int
    rpc_url: str


@dataclass(frozen=True)
class BindRequest:
    """A bind call signed by the agent's key, ready for the holder's own agent to send."""

    contract: str
    chain_id: int
    # The agent's key: the address the holder vouches for.
    key: str
    # Last block time, in Unix seconds, at which the ledger accepts the signature.
    deadline: int
    # The exact EIP-712 statement the key signed. It names the holder, so it stays out of logs and reprs.
    typed_data: dict[str, Any] = field(repr=False)
    signature: str
    calldata: str
    sentence: str

    def answer(self) -> dict[str, Any]:
        """What the owner's app is given."""
        return {
            "contract": self.contract,
            "chain_id": self.chain_id,
            "calldata": self.calldata,
            "deadline": self.deadline,
            "sentence": self.sentence,
        }


def checked_address(text: str) -> str:
    """
    The address in EIP-55 checksum form. Raises ValueError, in plain words, for anything that is not one.

    Mixed case is an EIP-55 checksum and must be right, so a mistyped character is caught. All lower or all upper case
    carries no checksum and is taken as it is, the way wallets and explorers take it.
    """
    if not _ADDRESS.fullmatch(text):
        raise ValueError("That is not an address. An address is 0x followed by 40 characters from 0-9 and a-f.")
    digits = text[2:]
    if digits not in (digits.lower(), digits.upper()) and not is_checksum_address(text):
        raise ValueError("That address has a typing error in it: its capital letters do not match. Copy it again.")
    return to_checksum_address(text)


def lane() -> Lane | None:
    """The lane as config.py sets it, or None while it is off or set wrong (a wrong setting is logged once)."""
    return _lane_of(config.AGENTID_LEDGER_ADDRESS, config.AGENTID_CHAIN_ID, config.AGENTID_RPC_URL)


@functools.lru_cache(maxsize=8)
def _lane_of(ledger: str, chain: str, rpc_url: str) -> Lane | None:
    if not ledger:
        return None
    try:
        address = checked_address(ledger)
    except ValueError:
        logger.error("[agentid] AGENTID_LEDGER_ADDRESS is not an address, so the Agent ID lane stays off")
        return None
    if not chain.isdigit() or int(chain) not in (BNB_CHAIN, BNB_TEST_NETWORK):
        logger.error("[agentid] AGENTID_CHAIN_ID must be %d or %d, so the Agent ID lane stays off", BNB_CHAIN, BNB_TEST_NETWORK)
        return None
    if not rpc_url.startswith(("https://", "http://")):
        logger.error("[agentid] AGENTID_RPC_URL is not a web address, so the Agent ID lane stays off")
        return None
    return Lane(ledger=address, chain_id=int(chain), rpc_url=rpc_url)


def lane_on() -> bool:
    return lane() is not None


# ── Reading the ledger ───────────────────────────────────────────────

_lock = threading.Lock()
_endpoint_checked_at: dict[Lane, float] = {}
_bound: dict[tuple[Lane, str], tuple[bool, float]] = {}


def clear_caches() -> None:
    """Forget every remembered answer. For tests, and for a server that wants to read the chain afresh."""
    with _lock:
        _endpoint_checked_at.clear()
        _bound.clear()


def _rpc(current: Lane, method: str, params: list[Any]) -> str:
    try:
        response = httpx.post(
            current.rpc_url,
            json={"jsonrpc": "2.0", "id": 1, "method": method, "params": params},
            timeout=READ_TIMEOUT_SECONDS,
        )
        response.raise_for_status()
        said = response.json()
    except (httpx.HTTPError, ValueError) as error:
        raise LedgerUnreadable(f"{method} failed: {type(error).__name__}") from error
    result = said.get("result") if isinstance(said, dict) else None
    if not isinstance(result, str) or not result.startswith("0x"):
        raise LedgerUnreadable(f"{method} gave no result")
    return result


def _call(current: Lane, data: bytes) -> bytes:
    result = _rpc(current, "eth_call", [{"to": current.ledger, "data": "0x" + data.hex()}, "latest"])
    try:
        return bytes.fromhex(result[2:])
    except ValueError as error:
        raise LedgerUnreadable("eth_call answered something that is not hex") from error


def _decode(types: list[str], raw: bytes) -> tuple[Any, ...]:
    # Every answer read here is made of static words, one per type. Anything longer or shorter is not this ledger;
    # an address with no contract at all answers with no bytes.
    if len(raw) != 32 * len(types):
        raise LedgerUnreadable(f"the ledger answered {len(raw)} bytes where {32 * len(types)} were expected")
    try:
        return tuple(eth_abi.decode(types, raw))
    except DecodingError as error:
        raise LedgerUnreadable(f"the ledger's answer did not decode as {types}") from error


def _address_word(address: str) -> bytes:
    return eth_abi.encode(["address"], [address])


def _check_endpoint(current: Lane) -> None:
    """
    An endpoint is believed only after it showed the right chain, and a ledger there that asks for a credential this
    lane accepts: on BNB Chain the Agent ID contract and nothing else, on the test network anything but none. A ledger
    that asks for none would make every key it binds count as vouched for by nobody in particular.
    """
    with _lock:
        checked_at = _endpoint_checked_at.get(current)
    if checked_at is not None and time.monotonic() - checked_at < ENDPOINT_TTL_SECONDS:
        return
    chain = _rpc(current, "eth_chainId", [])
    try:
        chain_id = int(chain, 16)
    except ValueError as error:
        raise LedgerUnreadable("eth_chainId answered something that is not a number") from error
    if chain_id != current.chain_id:
        raise LedgerUnreadable(f"the endpoint is on chain {chain_id}, not {current.chain_id}")
    (credential,) = _decode(["address"], _call(current, _CREDENTIAL))
    if current.chain_id == BNB_CHAIN and credential.lower() != AGENT_ID_CONTRACT.lower():
        raise LedgerUnreadable("on BNB Chain the ledger must ask for the Agent ID contract")
    if int(credential, 16) == 0:
        raise LedgerUnreadable("the ledger asks for no credential")
    with _lock:
        _endpoint_checked_at[current] = time.monotonic()


def _agent_key(user_id: str) -> PersonaKey:
    try:
        return registration.key_of(user_id)
    except registration.RegistrationError as error:
        raise NoAgent("Make your agent first.") from error


# ── Signing a bind ───────────────────────────────────────────────────


def bind_statement(current: Lane, holder: str, key: str, nonce: int, deadline: int) -> dict[str, Any]:
    """The EIP-712 statement PlaydeckLedger.bind checks, in eth_signTypedData_v4 form."""
    return {
        "types": _BIND_TYPES,
        "primaryType": "Bind",
        "domain": {
            "name": _DOMAIN_NAME,
            "version": _DOMAIN_VERSION,
            "chainId": current.chain_id,
            "verifyingContract": current.ledger,
        },
        "message": {"owner": holder, "key": key, "nonce": nonce, "deadline": deadline},
    }


def _holder(text: str) -> str:
    try:
        holder = checked_address(text.strip())
    except ValueError as error:
        raise BadHolderAddress(str(error)) from error
    if int(holder, 16) == 0:
        raise BadHolderAddress("That address cannot hold an Agent ID. Give the address your Agent ID is on.")
    return holder


def _sentence(current: Lane, calldata: str) -> str:
    """One line the holder pastes into their own agent, which has the Agentic Wallet. It asks for a preview first."""
    if current.chain_id == BNB_CHAIN:
        where, vouching = "on BNB Chain (chain id 56)", "my Agent ID"
    else:
        where, vouching = "on the BNB Chain test network (chain id 97)", "my test identity, the test network's stand-in for Agent ID"
    return (
        f"Using my Agentic Wallet {where}, preview a contract call to {current.ledger} with value 0 and input data "
        f"{calldata}, show me what it does, and send it only after I say yes. It is the bind call of the PlaydeckLedger "
        f"contract, and it vouches for my Playdeck agent's key with {vouching}."
    )


def bind_request(user_id: str, holder_address: str, *, now: float | None = None) -> BindRequest:
    """
    Sign the Bind statement for this user's own agent, naming `holder_address` as the owner, and build the bind call
    the holder sends. Reads the key's nonce from the ledger, so the signature fits the ledger's next binding of it.
    Raises an AgentIdError subclass, in plain words, when that cannot be done. `now` is Unix seconds; tests pass theirs.
    """
    current = lane()
    if current is None:
        raise LaneOff("Agent ID is not switched on on this server yet.")
    holder = _holder(holder_address)
    key = _agent_key(user_id)
    if holder == key.address:
        raise BadHolderAddress("That is your agent's own key. Give the address your Agent ID is on.")

    _check_endpoint(current)
    (owner,) = _decode(["address"], _call(current, _OWNER_OF + _address_word(key.address)))
    if int(owner, 16) != 0:
        raise AlreadyBound("Your agent's key already has an owner on chain. It has to be released before it is bound again.")
    (nonce,) = _decode(["uint256"], _call(current, _NONCES + _address_word(key.address)))

    deadline = int(time.time() if now is None else now) + BIND_DEADLINE_SECONDS
    typed_data = bind_statement(current, holder, key.address, nonce, deadline)
    signature = key.sign_typed_data(typed_data)
    calldata = "0x" + (_BIND + eth_abi.encode(["address", "uint256", "bytes"], [key.address, deadline, signature])).hex()
    # The holder's address stays out of the log: Playdeck keeps no record of who vouches for whom.
    logger.info("[agentid] %s: signed a bind request for key %s, nonce %d", user_id[:8], key.address, nonce)
    return BindRequest(
        contract=current.ledger,
        chain_id=current.chain_id,
        key=key.address,
        deadline=deadline,
        typed_data=typed_data,
        signature="0x" + signature.hex(),
        calldata=calldata,
        sentence=_sentence(current, calldata),
    )


# ── Is the agent bound ───────────────────────────────────────────────


def is_bound(user_id: str) -> bool:
    """
    True while a holder stands behind this user's agent's key on the ledger and still holds the credential
    (isVerified). False while the lane is off, and on any failure: a read that cannot be made never vouches.
    Remembered for BOUND_TTL_SECONDS when true and UNBOUND_TTL_SECONDS otherwise.
    """
    current = lane()
    if current is None:
        return False
    remembered_as = (current, user_id)
    with _lock:
        remembered = _bound.get(remembered_as)
    if remembered is not None and time.monotonic() < remembered[1]:
        return remembered[0]

    bound = _read_bound(current, user_id)
    until = time.monotonic() + (BOUND_TTL_SECONDS if bound else UNBOUND_TTL_SECONDS)
    with _lock:
        if len(_bound) >= _REMEMBERED_AGENTS:
            _bound.clear()
        _bound[remembered_as] = (bound, until)
    return bound


def _read_bound(current: Lane, user_id: str) -> bool:
    try:
        key = registration.key_of(user_id)
        _check_endpoint(current)
        verified, _owner = _decode(["bool", "address"], _call(current, _IS_VERIFIED + _address_word(key.address)))
        return bool(verified)
    except Exception as error:
        # Fail closed: an agent nobody can be shown to vouch for is not vouched for. Only the kind of failure is
        # logged; a LedgerUnreadable carries its reason, which names no person.
        reason = error.reason if isinstance(error, LedgerUnreadable) else type(error).__name__
        logger.warning("[agentid] %s: the ledger could not be read, so the agent counts as not bound: %s", user_id[:8], reason)
        return False

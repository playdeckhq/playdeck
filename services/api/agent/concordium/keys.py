"""
The persona's own key on another chain.

Each persona signs with a secp256k1 key that belongs to Base, the chain its payments run on.
Binding that key to its owner's Concordium account in the Key Registry (CIS-8) is what puts an
accountable owner behind the persona.

For now the key is derived from the developer seed and the persona's index, the same way its
Ed25519 key is, so no private key is stored anywhere. The sealed vault takes this over: there
the key is created inside the machine and never leaves it.
"""

from __future__ import annotations

import hashlib
import struct
from dataclasses import dataclass, field

from eth_account import Account
from eth_account.messages import encode_defunct, encode_typed_data
from eth_keys import keys as eth_keys

# Names the Key Registry uses for this kind of key and for the way it proves itself.
KEY_TYPE = "secp256k1-uncompressed"
PROOF_SCHEME = "ethereum-personal-sign"

# Domain separation. The same developer seed also yields each persona's Ed25519 key under a
# different salt (agent/playdeck_identity.py), and the two derivations must never give the
# same bytes.
_DERIVATION_SALT = b"playdeck:persona:secp256k1:"
# Order of the secp256k1 group. A private key is a number from 1 to this minus one.
_CURVE_ORDER = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141


@dataclass(frozen=True)
class PersonaKey:
    """A persona's key on the chain named by `namespace` (a CAIP-2 id such as eip155:84532)."""

    namespace: str
    address: str
    # Uncompressed public key as the Key Registry wants it: 04, then X, then Y.
    public_key_hex: str
    _private_key: bytes = field(repr=False)

    def external_key(self) -> dict:
        """The key in the shape the registry service takes it."""
        return {"namespace": self.namespace, "key_type": KEY_TYPE, "public_key_hex": self.public_key_hex}

    def sign_personal(self, message: bytes) -> str:
        """Sign `message` the way an Ethereum wallet signs a message, and return 65 bytes as hex."""
        signed = Account.sign_message(encode_defunct(primitive=message), private_key=self._private_key)
        return bytes(signed.signature).hex()

    def sign_typed_data(self, typed_data: dict) -> bytes:
        """
        Sign an EIP-712 message (`eth_signTypedData_v4` shape: types, primaryType, domain, message) and return the
        65 bytes r, s, v, with s in the lower half of the curve order and v 27 or 28.

        Only typed data is offered, never a bare 32-byte hash: the "\\x19\\x01" prefix EIP-712 puts in front of
        every digest keeps this key from ever signing a transaction or a personal message by way of this method.
        """
        signed = Account.sign_message(encode_typed_data(full_message=typed_data), private_key=self._private_key)
        return bytes(signed.signature)


def derive(developer_seed: bytes, index: int, namespace: str) -> PersonaKey:
    """Derive the key of the persona at `index`. The same inputs always give the same key."""
    if len(developer_seed) != 32:
        raise ValueError(f"the developer seed must be 32 bytes, got {len(developer_seed)}")
    if index < 0:
        raise ValueError("a persona's index cannot be negative")

    secret = hashlib.sha512(developer_seed + _DERIVATION_SALT + struct.pack(">I", index)).digest()[:32]
    # Nearly every 32-byte value is a valid key. One that is not (a chance of about 1 in 2**128)
    # is an error, never silently replaced, so a derivation can always be repeated.
    if not 0 < int.from_bytes(secret, "big") < _CURVE_ORDER:
        raise ValueError("the derived bytes are not a valid secp256k1 key")

    public = eth_keys.PrivateKey(secret).public_key
    return PersonaKey(
        namespace=namespace,
        address=public.to_checksum_address(),
        public_key_hex="04" + public.to_bytes().hex(),
        _private_key=secret,
    )

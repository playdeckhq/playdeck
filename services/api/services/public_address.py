"""
Whether a web address may be fetched on a persona's behalf.

A persona fetches addresses that come from what it reads and is asked: a page, a prompt, another agent. Any of
those can name this server's own neighbours (the cloud metadata service at 169.254.169.254, 127.0.0.1, the
vault's private address) and have the answer read back. So an address is fetched only when it is https, carries
no password, and every address its name resolves to is on the public internet. The caller then connects to the
checked address itself, not the name, so the name cannot point somewhere else between the check and the
connection (DNS rebinding).

The same rules as agent/a2a/open_client.py, without asyncio, for callers that fetch with plain httpx.
"""

from __future__ import annotations

import ipaddress
import socket
from urllib.parse import SplitResult, urlsplit, urlunsplit

import httpx


class BlockedAddress(ValueError):
    """The address may not be fetched. The message is one a person can read."""


def is_public(address: str) -> bool:
    ip = ipaddress.ip_address(address)
    # ::ffff:127.0.0.1 is 127.0.0.1 to the network stack, so it is judged as the IPv4 address it carries.
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    # is_global leaves out loopback, private, link-local, shared (100.64/10), reserved and unspecified.
    return ip.is_global and not ip.is_multicast


def checked_url(url: str) -> SplitResult:
    """The parts of an https address with a host, no user name or password, and a valid port."""
    try:
        parts = urlsplit(url.strip())
        port = parts.port
    except ValueError as error:
        raise BlockedAddress("That is not a web address.") from error
    if parts.scheme != "https":
        raise BlockedAddress("Only https addresses can be reached.")
    if not parts.hostname or parts.username is not None or parts.password is not None:
        raise BlockedAddress("That is not a web address a service can be reached at.")
    if port is not None and not 0 < port < 65536:
        raise BlockedAddress("That address names no valid port.")
    return parts


def public_address(host: str, port: int) -> str:
    """One public IP address of the host. Refuses a host with any non-public address among its answers."""
    try:
        literal = ipaddress.ip_address(host)
    except ValueError:
        literal = None
    if literal is not None:
        if not is_public(host):
            raise BlockedAddress("That address is not on the public internet.")
        return host
    try:
        answers = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except (socket.gaierror, UnicodeError) as error:
        raise BlockedAddress(f"{host} could not be found.") from error
    addresses = list(dict.fromkeys(str(answer[4][0]) for answer in answers))
    if not addresses:
        raise BlockedAddress(f"{host} could not be found.")
    # One private answer among public ones is how a rebinding attack starts. All must be public.
    if not all(is_public(address) for address in addresses):
        raise BlockedAddress(f"{host} points at an address that is not on the public internet.")
    return addresses[0]


def pinned(url: str) -> tuple[str, str, str]:
    """
    Check `url` and resolve it once. Returns the address to connect to (the IP in place of the name), the Host
    header to send and the name to give TLS (SNI and the certificate check), so the request reaches the IP that
    was checked while the server still sees, and proves, the name.
    """
    parts = checked_url(url)
    host = parts.hostname or ""
    port = parts.port or 443
    address = public_address(host, port)
    netloc = f"[{address}]:{port}" if ":" in address else f"{address}:{port}"
    return urlunsplit(parts._replace(netloc=netloc)), parts.netloc, host


def fetch_capped(url: str, *, max_bytes: int, timeout: float) -> tuple[int, bytes]:
    """
    GET a public address under the rules above: connected to the checked IP, no redirect followed, at most
    `max_bytes` read. Returns the status and the body. Raises BlockedAddress or httpx.HTTPError.
    """
    address, host_header, host = pinned(url)
    # trust_env off: a proxy from the environment would connect to the name again, not to the checked IP.
    with httpx.Client(timeout=timeout, follow_redirects=False, trust_env=False) as client:
        with client.stream("GET", address, headers={"Host": host_header, "Accept": "application/json"}, extensions={"sni_hostname": host}) as response:
            body = bytearray()
            for chunk in response.iter_bytes():
                body.extend(chunk[: max_bytes - len(body)])
                if len(body) >= max_bytes:
                    break
            return response.status_code, bytes(body)

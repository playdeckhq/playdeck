"""
Concordium, the network underneath every persona.

  service.py       client for Concordium's hosted registry service (reads, and builds contract calls)
  keys.py          the persona's own key on another chain, which the Key Registry binds to its owner
  registration.py  the three owner-signed steps that give a persona a checkable badge
  dev_signer.py    local development only: sign those steps with a test key in place of a wallet
"""

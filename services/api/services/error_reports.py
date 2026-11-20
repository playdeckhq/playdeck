"""
Error reports to Sentry, sent only when SENTRY_DSN is set.

What leaves the server is the error and where it happened, never what a person wrote or holds: no request bodies,
cookies or headers, no values of local variables (a stack frame can hold a message, a token or a calendar entry),
and no user details beyond Sentry's own random ids. Model calls are traced for timing and the tools they used,
not for their prompts or replies, because `send_default_pii` is off.
"""

from __future__ import annotations

import logging

import config

logger = logging.getLogger(__name__)

# One in ten requests is timed. Enough to see slow routes without spending the plan's quota on every page load.
_TRACES_SAMPLE_RATE = 0.1


def _without_content(event: dict, _hint: dict) -> dict:
    request = event.get("request")
    if isinstance(request, dict):
        for field in ("data", "cookies", "headers", "query_string"):
            request.pop(field, None)
    event.pop("user", None)
    return event


def start() -> bool:
    if not config.SENTRY_DSN:
        return False
    import sentry_sdk

    sentry_sdk.init(
        dsn=config.SENTRY_DSN,
        environment="production" if config.FRONTEND_URL.startswith("https://") else "local",
        send_default_pii=False,
        include_local_variables=False,
        max_request_body_size="never",
        traces_sample_rate=_TRACES_SAMPLE_RATE,
        before_send=_without_content,
        before_send_transaction=_without_content,
    )
    logger.info("[errors] reports go to Sentry")
    return True

"""
Persona tool: buy one answer from a paid agent service.

The paying itself is agent/concordium/payments.py. This file is the form the persona's model sees
it in: plain results, and plain words when nothing was bought.
"""

from __future__ import annotations

import logging

from agent.concordium import payments

logger = logging.getLogger(__name__)


def buy_from_agent_service(url: str, user_id: str = "") -> dict:
    """Fetch `url` for the principal's persona, paying the seller in CCD if it asks and the price is within the principal's limit."""
    if not user_id:
        return {"status": "error", "error_message": "I can only pay on behalf of a signed-in principal."}
    try:
        bought = payments.buy(user_id, url.strip())
    except payments.PaymentError as error:
        return {"status": "not_bought", "error_message": str(error)}
    except Exception:
        logger.exception("[payments] buying from %s failed", url)
        return {"status": "error", "error_message": "The purchase failed for a reason I could not read.", "hint": "Check the Receipts page before trying again."}
    return {
        "status": "success",
        "http_status": bought["status"],
        "reply_text": bought["body"],
        # None when the service asked for nothing. Otherwise what was paid, to whom, and the transaction on Concordium.
        "paid": bought["paid"],
    }

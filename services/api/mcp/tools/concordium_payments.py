"""
Persona tool: buy one answer from a paid agent service.

The paying itself is agent/concordium/payments.py. This file is the form the persona's model sees
it in: plain results, and plain words when nothing was bought.
"""

from __future__ import annotations

import logging

from agent.concordium import payments

logger = logging.getLogger(__name__)


# json_body is typed `dict = None`, as call_playdeck_service's data is: the orchestrator turns the annotation into the
# model's parameter type, and reads "dict | None" as a string.
def buy_from_agent_service(url: str, user_id: str = "", json_body: dict = None) -> dict:
    """
    Fetch `url` for the principal's persona, paying the seller if it asks and the price is within the principal's
    budget. With `json_body`, the request is a POST of that JSON object.

    Args:
        url: The paid address, https only.
        user_id: Auto-injected by the orchestrator: the calling principal.
        json_body: A JSON object to POST, for a seller that takes its question in the body (for example {"mint": "..."}).
                   Leave it out for a GET.
    """
    if not user_id:
        return {"status": "error", "error_message": "I can only pay on behalf of a signed-in principal."}
    address = url.strip()
    try:
        # Asked here before anything else, and again inside payments.buy, which every caller passes.
        payments.check_may_buy(user_id, address)
        bought = payments.buy(user_id, address, body=json_body)
    except payments.ApprovalNeeded as waiting:
        # Nothing was paid. The owner approves with a passkey in the app, so the persona hands them the link.
        return {"status": "needs_approval", "error_message": f"{waiting} Approve it here: {waiting.link}", "approve_url": waiting.link}
    except payments.NotAllowed as refused:
        # Nothing was asked or paid. The words say what is missing (a proof, or an agent switched off), to pass on.
        return {"status": "not_allowed", "error_message": str(refused)}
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

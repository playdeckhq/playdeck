"""
Playdeck Market for the signed-in owner, and the gate's two calls about digital items (MARKET-SPEC.md, section 5).

    GET    /api/market/mine                                 the owner's listings, sales and purchases
    POST   /api/market/listings                             put an item up for sale
    PATCH  /api/market/listings/{id}                        change it, withdraw it, or put it back
    DELETE /api/market/listings/{id}                        take it down for good
    POST   /api/market/listings/{id}/photos                 add a photo (multipart, field "photo")
    DELETE /api/market/listings/{id}/photos/{photo_id}      remove one
    POST   /api/market/listings/{id}/offer                  offer a price for a commission
    POST   /api/market/deals/{id}/respond                   accept, decline or counter; cancel a deal not paid in yet
    POST   /api/market/listings/{id}/order                  order a commission at its price, paid through escrow
    POST   /api/market/deals/{id}/escrow/prepare            what the buyer's wallet sends to pay into escrow
    POST   /api/market/deals/{id}/escrow/sponsor            the same call, co-signed by Playdeck's fee payer
    POST   /api/market/deals/{id}/escrow/sent               the buyer sent it: read the chain, then mark the deal funded
    POST   /api/market/deals/{id}/deliver                   the seller hands over the commission's file
    POST   /api/market/deals/{id}/release/prepare|sponsor|sent   the buyer is happy: pay the seller out of escrow
    POST   /api/market/deals/{id}/refund/prepare|sponsor|sent    the money goes back to the buyer
    POST   /api/market/listings/{id}/buy-now                the buyer's agent buys a digital item over x402
    GET    /api/market/deals/{id}/download                  the buyer fetches what they paid for (either kind)
    GET    /api/market/download/{token}                     a digital item through a one-time link, for a buyer outside Playdeck

    GET    /api/market/internal/listings/{id}/price         the gate: what a digital item costs and whom it pays
    POST   /api/market/internal/paid                        the gate: a digital item was paid for

Money. Amounts are whole micro CCD, kept and sent as digit strings, never floats. The agent never moves a buyer's
escrow money: the buyer's own wallet signs open, release and refund; this API only builds the parameter and then reads
the chain (agent/concordium/escrow.py). A deal becomes funded, released or refunded only once the escrow contract
itself holds a deal whose listing is this deal's id, whose seller is the seller's registered owner account, whose amount
is the agreed amount, and whose state is the one claimed. The seller's account is read from the API's own registry
record (agent/market.py, seller_of), never from the listing.

Two kinds (section 7, digital first): a digital item is a ready file bought at once over x402, any number of times; a
commission is custom digital work, ordered or haggled over, paid into escrow, delivered as a file through Playdeck and
then released by the buyer (or refunded: by the buyer after the deadline, by the seller at any time).

Who may do what: every owner route acts on the signed-in owner's own agent (the body's directory names it) and their
own deals. A seller must be at level verified or facts; buying a digital item, like any payment, needs facts; an 18+
item needs a buyer who proved they are an adult (facts); an EU-only item needs a buyer whose owner holds a fresh proof
of living in the EU. The body keeps listings and deals and enforces their status rules.
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
import uuid
from datetime import datetime, timezone
from typing import Any

from fastapi import APIRouter, Body, Depends, File, HTTPException, Request, Response, UploadFile, status
from starlette.datastructures import UploadFile as StarletteUploadFile

import config
from agent import body_client, market, power
from agent.concordium import escrow, gate, outside_agents, payments, registration, sellers, service, sponsoring
from api.agent_body import ask_body, own_agent_name, require_body
from api.auth import get_current_user
from api.guards import public

logger = logging.getLogger(__name__)

router = APIRouter()

_VERIFY_FIRST = "Verify yourself as the owner on Concordium first. Only verified people sell on the market."
_REVOKED = "Your agent's entry on Concordium is revoked, so it can sell nothing."
_ADULT_FIRST = "This item is for adults only. Prove you are an adult on Concordium first (Verified owner)."
_EU_FIRST = "This item is sold to buyers in the EU only. Prove on Concordium that you live in the EU first (Verified owner)."
_UNKNOWN_REGION_WORDS = "This item is limited to a region Playdeck cannot check, so it cannot be bought here."
_NOT_ON_MARKET = "That item is not on the market."
_NOT_YOUR_DEAL = "That is not one of your deals."
_NOT_YOUR_LISTING = "That is not one of your listings."
_OWN_ITEM = "That is your own item."
_SELLER_CANNOT_SELL = "The seller cannot sell right now. Nothing was done."
_TOO_MANY_DEALS = f"You already have {market.MAX_OPEN_DEALS} deals going. Finish or cancel one first."
_MARKET_DOWN = "The market could not be reached just now, so nothing changed. Try again in a minute."
_CHAIN_DOWN = "Concordium could not be read just now, so nothing changed. Try again in a minute."
_LISTING_RULE = "Check the item: a title of 3 to 80 characters, a category, a kind and a price above 0 and up to 100000 CCD."
_FILE_RULE = "A digital item needs its file, uploaded or from your agent's workspace; a commission has none until it is delivered."
_DELIVERY_RULE = "Deliver one file of at most 25 MB."
_UPLOAD_RULE = "Upload one file of at most 25 MB to sell."
_MULTIPART = "multipart/form-data"
# The listing's fields in a multipart create are JSON text, a few KB at most; the body takes at most this much.
_MAX_LISTING_PART_BYTES = 16 * 1024
_NOT_TAKEN = "The file was not taken, so nothing was delivered."
_DISPUTED_NO_CLAIM = "The buyer rejected the delivery, so the money cannot be claimed. Deliver a new file, or refund the buyer."
_REJECTED_ONCE_NO_CLAIM = "The buyer rejected this work once, so it cannot be claimed any more: you are paid when the buyer releases it."
_LOCKED = "Payment is locked until the buyer releases it or the seller refunds it"
_DELIVERED_NO_REFUND = "The work was delivered, so the money is no longer yours to take back. Release it, or ask the seller to refund."
_PRICE_RULE = "Give the price as a whole number of micro CCD, above 0 and up to 100000 CCD."
_PHOTO_RULE = "A photo is a JPEG, PNG or WebP image of at most 5 MB."

# The body's reasons (services/agents, market routes) beyond the ones every owner route shares (agent_body.ask_body).
_HAS_DEALS = "This item has deals on it, so it cannot be changed that way. Withdraw it instead."
_MOVED_ON = "This deal has moved on since. Look at it again in Market."
_LISTING_REFUSALS = {
    "level": (403, _VERIFY_FIRST),
    "listing_limit": (409, "Your agent already has 30 items for sale, the most it can hold. Take one down first."),
    "listing_changed": (409, "This item changed at the same moment. Look at it again and retry."),
    "photo_limit": (409, "An item has at most 6 photos. Remove one first."),
    "listing_not_found": (404, _NOT_YOUR_LISTING),
    "photo_not_found": (404, "That is not one of this item's photos."),
    "listing_sold": (409, "This item is sold. It cannot be changed."),
    "listing_reserved": (409, "This item has a deal going. Finish or cancel it first."),
    "listing_has_deals": (409, _HAS_DEALS),
    "file_path_invalid": (400, "Pick a file inside your agent's workspace."),
    "file_not_found": (400, "That file is not in your agent's workspace."),
    "file_too_large": (400, "That file is too big to sell."),
    "photo_type_invalid": (400, _PHOTO_RULE),
    "photo_too_large": (400, _PHOTO_RULE),
    "photo_empty": (400, _PHOTO_RULE),
    "computer_busy": (409, "Your agent's computer is busy. Try again in a minute."),
    "computer_unavailable": (503, "Your agent's computer could not be reached to copy the file. Try again in a minute."),
    "file_path_required": (400, _FILE_RULE),
    "file_path_not_for_commission": (400, _FILE_RULE),
}
# Every 400 the body names for a listing's fields is answered with the rule, never the owner's own text.
for _code in ("title_invalid", "description_invalid", "kind_invalid", "category_invalid", "price_invalid", "adult_only_invalid", "region_only_invalid", "location_invalid", "status_invalid", "nothing_to_change"):
    _LISTING_REFUSALS[_code] = (400, _LISTING_RULE)
# A listing whose file is uploaded: the listing's own refusals, plus the body's for the bytes.
_LISTING_UPLOAD_REFUSALS = {
    **_LISTING_REFUSALS,
    "file_empty": (400, _UPLOAD_RULE),
    "file_too_large": (413, _UPLOAD_RULE),
    "file_name_invalid": (400, f"{_UPLOAD_RULE} Give it a plain file name."),
    "file_required": (400, f"{_UPLOAD_RULE} Send it in the field \"file\"."),
    "file_path_not_for_commission": (400, _FILE_RULE),
    "file_path_with_upload": (400, "Upload the file, or name one in your agent's workspace, not both."),
    "not_digital": (409, "Only a digital item has a file; a commission's file is delivered after the sale."),
}
# The form itself, as the body read it. The API checks the same before it calls, so these mean the two disagree.
for _code in ("invalid_form", "listing_invalid", "invalid_json"):
    _LISTING_UPLOAD_REFUSALS[_code] = (400, _LISTING_RULE)
_DEAL_REFUSALS = {
    "deal_limit": (409, _TOO_MANY_DEALS),
    "deal_exists": (409, "You already have a deal going on this item. Look at it in Market."),
    "listing_not_available": (409, "That item is no longer for sale."),
    "listing_not_found": (404, _NOT_ON_MARKET),
    "deal_not_found": (404, _NOT_YOUR_DEAL),
    "own_listing": (409, _OWN_ITEM),
    "seller_unavailable": (409, _SELLER_CANNOT_SELL),
    "deal_changed": (409, _MOVED_ON),
    "status_not_allowed": (409, _MOVED_ON),
    "offers_closed": (409, _MOVED_ON),
    "offer_limit": (409, "This deal has had as many offers as it can take. Accept or decline the last one."),
    "escrow_mismatch": (409, "This deal is already tied to another escrow. Nothing changed."),
    "level": (409, _SELLER_CANNOT_SELL),
}
_DELIVERY_REFUSALS = {
    **_DEAL_REFUSALS,
    "not_commission": (409, "Only a commission is delivered; a digital item's file goes to its buyer when they pay."),
    "status_not_allowed": (409, "Deliver once the buyer has paid into escrow, and before the money is released or refunded."),
    "file_name_invalid": (400, f"{_DELIVERY_RULE} Give it a plain file name."),
    "past_deadline": (409, "The deadline to deliver has passed. Refund the buyer, or agree a new deal."),
    "file_empty": (400, _DELIVERY_RULE),
    "file_too_large": (413, _DELIVERY_RULE),
    "file_path_invalid": (400, "Pick a file inside your agent's workspace."),
    "file_not_found": (400, "That file is not in your agent's workspace."),
    "file_outside_workspace": (400, "Pick a file inside your agent's workspace."),
    "file_unreadable": (502, f"Your agent's computer could not read that file. {_NOT_TAKEN}"),
    "computer_busy": (409, f"Your agent's computer is busy. Try again in a minute. {_NOT_TAKEN}"),
    "computer_unavailable": (503, f"Your agent's computer could not be reached. {_NOT_TAKEN}"),
}

_LISTING_FIELDS = (
    "id", "agent", "title", "description", "kind", "category", "price_micro_ccd", "adult_only", "region_only", "photos",
    "file", "status", "created_at", "updated_at", "seller",
)
_DEAL_FIELDS = (
    "id", "listing_id", "kind", "buyer_user_id", "buyer_agent", "seller_agent", "amount_micro_ccd", "status", "offers",
    "escrow", "payment", "delivery", "created_at", "updated_at",
)
# The least time a buyer's escrow deadline must leave the seller to deliver: escrow.DEADLINE_DAYS from when the deal
# was agreed (prepare asks for that many days from when it builds the call, which is later). A wallet that sent a
# shorter one could take the money back before the seller had their week, so such a payment is not this deal's. The
# slack covers a clock between the body (which stamps the agreement) and this server that runs a little ahead.
_MIN_DEADLINE_MS = escrow.DEADLINE_DAYS * escrow.DAY_MS
_CLOCK_SLACK_MS = 10 * 60 * 1000
# The statuses a commission holds money in escrow in: paid in, and maybe delivered.
_HELD = ("funded", "delivered", "disputed")
# What an EU-only listing asks the buyer's owner to have proved (agent/concordium/owner_proof.FACTS).
_REGION_FACTS = {"EU": "eu-residence"}
# Matches a file name as it may go into a Content-Disposition header: anything but the characters that would end the
# quoted value or the header (quote, backslash, control characters). Every other character is replaced by "_".
_UNSAFE_FILE_NAME = re.compile(r'["\\\x00-\x1f\x7f]')


# ── Reading ──────────────────────────────────────────────────────────


@router.get("/mine")
def mine(user: dict = Depends(get_current_user)) -> dict:
    """The owner's listings and sales (as their agent's), and their purchases."""
    user_id = user["id"]
    require_body()
    name = _own_name_or_none(user_id)
    listings: list[dict] = []
    sales: list[dict] = []
    if name is not None:
        listings = ask_body(lambda: body_client.own_listings(name), user_id, "list their listings", unreachable=_MARKET_DOWN)
        sales = ask_body(lambda: body_client.seller_deals(name), user_id, "list their sales", unreachable=_MARKET_DOWN)
    purchases = ask_body(lambda: body_client.buyer_deals(user_id), user_id, "list their purchases", unreachable=_MARKET_DOWN)
    return {
        "name": name,
        "listings": [_listing_view(item) for item in listings],
        "sales": [_deal_view(item) for item in sales],
        "purchases": [_deal_view(item) for item in purchases],
    }


# ── Selling ──────────────────────────────────────────────────────────


@router.post("/listings", status_code=201)
async def create_listing(request: Request, user: dict = Depends(get_current_user)) -> dict:
    """
    Put one item up for sale, as the owner's agent. Only a verified owner's agent sells. JSON is the listing, a digital
    one naming its file in the agent's workspace (file_path). Multipart is the listing as JSON text in the field
    "listing" and a digital item's file uploaded in the field "file": the market keeps the bytes itself, so listing a
    file needs no running computer.
    """
    if (request.headers.get("content-type") or "").lower().startswith(_MULTIPART):
        form = await request.form()
        payload = await _listing_part(form.get("listing"))
        upload = await _uploaded_file(form, _UPLOAD_RULE)
        return await asyncio.to_thread(list_item, user["id"], payload, upload=upload)
    try:
        payload = await request.json()
    except ValueError:
        payload = None
    return await asyncio.to_thread(list_item, user["id"], payload)


def list_item(user_id: str, payload: object, *, upload: tuple[str, bytes] | None = None) -> dict:
    """Put one item up for sale as the owner's agent: `payload` the listing's fields, `upload` its file as (name, bytes)."""
    require_body()
    _require_seller_level(user_id)
    try:
        fields = body_client.listing_fields(payload, uploaded_file=upload is not None)
    except ValueError as error:
        raise HTTPException(status_code=400, detail=f"{_LISTING_RULE} ({error})")
    name = own_agent_name(user_id)
    if upload is None:
        listing = ask_body(
            lambda: body_client.create_listing(name, fields), user_id, "make a listing", refusals=_LISTING_REFUSALS, unreachable=_MARKET_DOWN
        )
    else:
        file_name, content = upload
        listing = ask_body(
            lambda: body_client.create_listing_with_file(name, fields, file_name, content),
            user_id,
            "make a listing",
            refusals=_LISTING_UPLOAD_REFUSALS,
            unreachable=_MARKET_DOWN,
        )
    market.receipt(
        user_id,
        f"Put {_quoted(listing)} up for sale at {market.ccd(listing['price_micro_ccd'])}",
        detail=f"listed by your agent {name} on the market",
        source=f"market-listing:{listing['id']}",
    )
    return {"listing": _listing_view(listing)}


@router.post("/listings/{listing_id}/file")
async def replace_listing_file(listing_id: str, request: Request, user: dict = Depends(get_current_user)) -> dict:
    """
    Replace the file of one of the owner's digital listings with an upload (multipart, field "file"). The market keeps
    the bytes itself, so no computer is woken. A listing someone has bought keeps its file (the body refuses).
    """
    ref = _listing_ref(listing_id)
    if not (request.headers.get("content-type") or "").lower().startswith(_MULTIPART):
        raise HTTPException(status_code=400, detail=f"{_UPLOAD_RULE} Send it in the field \"file\".")
    upload = await _uploaded_file(await request.form(), _UPLOAD_RULE)
    return await asyncio.to_thread(_replace_listing_file, user["id"], ref, upload)


def _replace_listing_file(user_id: str, ref: str, upload: tuple[str, bytes]) -> dict:
    require_body()
    _require_seller_level(user_id)
    name = own_agent_name(user_id)
    file_name, content = upload
    listing = ask_body(
        lambda: body_client.replace_listing_file(name, ref, file_name, content),
        user_id,
        "replace a listing's file",
        refusals=_LISTING_UPLOAD_REFUSALS,
        unreachable=_MARKET_DOWN,
    )
    stored = listing.get("file") if isinstance(listing.get("file"), dict) else {}
    stamp = stored.get("sha256") or f"{len(content)}:{file_name}"
    market.receipt(user_id, f"Replaced the file of {_quoted(listing)}", detail=f"now {file_name}", source=f"market-listing-file:{ref}:{stamp}")
    return {"listing": _listing_view(listing)}


async def _listing_part(part: object) -> object:
    """The listing's fields from a multipart create: JSON text, sent as a plain field or as a file part."""
    if isinstance(part, StarletteUploadFile):
        raw = await part.read(_MAX_LISTING_PART_BYTES + 1)
    elif isinstance(part, str):
        raw = part.encode()
    else:
        raise HTTPException(status_code=400, detail=f"{_LISTING_RULE} Send it as JSON in the field \"listing\".")
    if len(raw) > _MAX_LISTING_PART_BYTES:
        raise HTTPException(status_code=400, detail=_LISTING_RULE)
    try:
        return json.loads(raw)
    except ValueError:
        raise HTTPException(status_code=400, detail=f"{_LISTING_RULE} Send it as JSON in the field \"listing\".")


async def _uploaded_file(form: Any, rule: str) -> tuple[str, bytes]:
    """The one file in the field "file" of a multipart form, as (clean name, bytes), at most 25 MB."""
    upload = form.get("file")
    if not isinstance(upload, StarletteUploadFile):
        raise HTTPException(status_code=400, detail=f"{rule} Send it in the field \"file\".")
    # One byte over the limit is enough to know it is too big, without reading a huge upload whole.
    content = await upload.read(body_client.MAX_DELIVERY_BYTES + 1)
    if not content or len(content) > body_client.MAX_DELIVERY_BYTES:
        raise HTTPException(status_code=400, detail=rule)
    try:
        return body_client.delivery_name(upload.filename or ""), content
    except ValueError:
        raise HTTPException(status_code=400, detail=f"{rule} Give it a plain file name.")


@router.patch("/listings/{listing_id}")
def update_listing(listing_id: str, payload: Any = Body(default=None), user: dict = Depends(get_current_user)) -> dict:
    """Change one of the owner's listings, withdraw it ("withdrawn") or put it back ("active")."""
    user_id = user["id"]
    ref = _listing_ref(listing_id)
    try:
        changes = body_client.listing_fields(payload, partial=True)
    except ValueError as error:
        raise HTTPException(status_code=400, detail=f"{_LISTING_RULE} ({error})")
    require_body()
    if changes.get("status") == "active" or set(changes) - {"status"}:
        _require_seller_level(user_id)
    name = own_agent_name(user_id)
    listing = ask_body(
        lambda: body_client.update_listing(name, ref, changes), user_id, "change a listing", refusals=_LISTING_REFUSALS, unreachable=_MARKET_DOWN
    )
    if changes.get("status") == "withdrawn":
        what = f"Took {_quoted(listing)} off the market"
    elif changes.get("status") == "active":
        what = f"Put {_quoted(listing)} back on the market"
    else:
        what = f"Changed {_quoted(listing)} on the market"
    market.receipt(user_id, what, detail=f"changed {', '.join(sorted(changes))}")
    return {"listing": _listing_view(listing)}


@router.delete("/listings/{listing_id}")
def delete_listing(listing_id: str, user: dict = Depends(get_current_user)) -> dict:
    """Take one of the owner's listings down for good. Removing one that is already gone is not an error."""
    user_id = user["id"]
    ref = _listing_ref(listing_id)
    name = own_agent_name(user_id)
    removed = ask_body(
        lambda: body_client.delete_listing(name, ref), user_id, "remove a listing", refusals=_LISTING_REFUSALS, unreachable=_MARKET_DOWN
    )
    if removed:
        market.receipt(user_id, "Removed an item from the market", detail=f"listing {ref}", source=f"market-listing-removed:{ref}")
    return {"id": ref, "removed": removed}


@router.post("/listings/{listing_id}/photos", status_code=201)
async def add_photo(
    listing_id: str,
    photo: UploadFile | None = File(default=None),
    file: UploadFile | None = File(default=None),
    user: dict = Depends(get_current_user),
) -> dict:
    """Add one photo to one of the owner's listings (multipart field "photo", or "file"). The bytes go to the body as they came."""
    ref = _listing_ref(listing_id)
    photo = photo or file
    if photo is None:
        raise HTTPException(status_code=400, detail=_PHOTO_RULE)
    content_type = (photo.content_type or "").split(";")[0].strip().lower()
    # One byte over the limit is enough to know it is too big, without reading a huge upload whole.
    content = await photo.read(body_client.MAX_PHOTO_BYTES + 1)
    if content_type not in body_client.PHOTO_TYPES or not content or len(content) > body_client.MAX_PHOTO_BYTES:
        raise HTTPException(status_code=400, detail=_PHOTO_RULE)
    return await asyncio.to_thread(_add_photo, user["id"], ref, content, content_type)


def _add_photo(user_id: str, ref: str, content: bytes, content_type: str) -> dict:
    name = own_agent_name(user_id)
    photo_id = ask_body(
        lambda: body_client.add_listing_photo(name, ref, content, content_type),
        user_id,
        "add a photo",
        refusals=_LISTING_REFUSALS,
        unreachable=_MARKET_DOWN,
    )
    return {"listing_id": ref, "photo_id": photo_id}


@router.delete("/listings/{listing_id}/photos/{photo_id}")
def delete_photo(listing_id: str, photo_id: str, user: dict = Depends(get_current_user)) -> dict:
    user_id = user["id"]
    ref = _listing_ref(listing_id)
    try:
        photo = body_client.photo_ref(photo_id)
    except ValueError:
        raise HTTPException(status_code=400, detail="That is not one of this item's photos.")
    name = own_agent_name(user_id)
    removed = ask_body(
        lambda: body_client.delete_listing_photo(name, ref, photo), user_id, "remove a photo", refusals=_LISTING_REFUSALS, unreachable=_MARKET_DOWN
    )
    return {"listing_id": ref, "photo_id": photo, "removed": removed}


# ── Offers and orders (commissions) ──────────────────────────────────


@router.post("/listings/{listing_id}/offer", status_code=201)
def make_offer(listing_id: str, payload: Any = Body(default=None), user: dict = Depends(get_current_user)) -> dict:
    """Offer a price for a commission. The seller's owner is told, and their agent too when it is live."""
    user_id = user["id"]
    listing, seller = _buyable(listing_id, user_id, kind="commission")
    amount = _amount(_field(payload, "amount_micro_ccd"))
    if int(amount) > int(listing["price_micro_ccd"]):
        raise HTTPException(status_code=400, detail="Offer at most the asking price. To pay the asking price, order it.")
    note = _note(_field(payload, "note"))
    _require_room_for_a_deal(user_id, listing["id"])
    offer = {"by": "buyer", "amount_micro_ccd": amount, "note": note, "at": market.now_ms()}
    deal = _open_deal(user_id, listing, amount=amount, status="offered", offers=[offer])
    title = _quoted(listing)
    market.receipt(user_id, f"Offered {market.ccd(amount)} for {title}", detail=_with_note(f"to {seller.name}", note), source=f"market-offer:{deal['id']}:0")
    market.receipt(
        seller.user_id,
        f"Got an offer of {market.ccd(amount)} for {title}",
        detail=_with_note("on the market; accept, counter or decline it in Market", note),
        decided_by="rule",
        source=f"market-offer-in:{deal['id']}:0",
    )
    market.note(seller.user_id, f"Offer of {market.ccd(amount)} for {title}: accept, counter or decline it in Market")
    market.tell_seller_agent(user_id, seller, _offer_message(listing, amount, note))
    return {"deal": _deal_view(deal)}


@router.post("/deals/{deal_id}/respond")
def respond(deal_id: str, payload: Any = Body(default=None), user: dict = Depends(get_current_user)) -> dict:
    """
    Answer the latest offer: the seller's owner answers the buyer's offer, the buyer answers the seller's counter.
    accept (the buyer then pays the agreed price into escrow), decline, or counter with a new amount ("amount_micro_ccd",
    or "amount"). Either side may cancel an accepted deal while nothing is paid into escrow yet.
    """
    user_id = user["id"]
    action = _field(payload, "action")
    if action not in ("accept", "decline", "counter", "cancel"):
        raise HTTPException(status_code=400, detail="Answer with accept, decline, counter or cancel.")
    deal = _deal(deal_id)
    role = _role(deal, user_id)
    if action == "cancel":
        return _cancel(deal, user_id, role)
    turn = "seller" if deal["status"] == "offered" else "buyer" if deal["status"] == "countered" else None
    if turn is None:
        raise HTTPException(status_code=409, detail=f"This deal is {deal['status']}; there is no offer to answer.")
    if turn != role:
        raise HTTPException(status_code=409, detail="The other side has the next word on this deal.")
    listing = _listing_for(deal)
    title = _quoted(listing) if listing else "an item"
    other = _other_side(deal, role, listing)
    if action == "decline":
        updated = _update_deal(user_id, deal["id"], {"status": "declined"})
        market.receipt(user_id, f"Declined the offer for {title}", source=f"market-deal:{deal['id']}:declined")
        _tell(other, f"Your offer for {title} was declined", deal["id"], "declined")
        return {"deal": _deal_view(updated)}
    if listing is None:
        raise HTTPException(status_code=409, detail="That item is no longer on the market.")
    if action == "accept":
        _require_deal_can_go_on(listing, deal)
        amount = _latest_amount(deal)
        updated = _update_deal(user_id, deal["id"], {"status": "accepted"})
        market.receipt(user_id, f"Agreed {market.ccd(amount)} for {title}", detail="the work starts once the buyer pays it into escrow", source=f"market-deal:{deal['id']}:accepted")
        _tell(other, f"Deal agreed at {market.ccd(amount)} for {title}" + (": pay it into escrow in Market" if role == "seller" else ""), deal["id"], "accepted")
        return {"deal": _deal_view(updated)}
    # "amount" is read too: the app's counter form sends it under that name.
    amount = _amount(_field(payload, "amount_micro_ccd") if _field(payload, "amount_micro_ccd") is not None else _field(payload, "amount"))
    note = _note(_field(payload, "note"))
    offer = {"by": role, "amount_micro_ccd": amount, "note": note, "at": market.now_ms()}
    next_status = "countered" if role == "seller" else "offered"
    # The body takes the newest offer's amount as the deal's amount.
    updated = _update_deal(user_id, deal["id"], {"status": next_status, "offer": offer})
    rounds = len(deal.get("offers") or [])
    market.receipt(user_id, f"Countered with {market.ccd(amount)} for {title}", detail=_with_note("on the market", note), source=f"market-offer:{deal['id']}:{rounds}")
    _tell(other, f"Counter-offer of {market.ccd(amount)} for {title}: answer it in Market", deal["id"], f"counter-{rounds}")
    return {"deal": _deal_view(updated)}


@router.post("/listings/{listing_id}/order", status_code=201)
def order(listing_id: str, user: dict = Depends(get_current_user)) -> dict:
    """
    Order a commission at its asking price, through escrow: the deal starts accepted. The buyer then pays into escrow
    from their own wallet (escrow/prepare and escrow/sent); nothing is paid here. Ordering again answers the same deal.
    """
    user_id = user["id"]
    _escrow_on()
    listing, seller = _buyable(listing_id, user_id, kind="commission")
    existing = _open_deal_on(user_id, listing["id"])
    if existing is not None and existing["status"] == "accepted" and str(existing["amount_micro_ccd"]) == str(listing["price_micro_ccd"]):
        return {"deal": _deal_view(existing)}
    _require_room_for_a_deal(user_id, listing["id"])
    amount = body_client.micro_ccd(listing["price_micro_ccd"])
    deal = _open_deal(user_id, listing, amount=amount, status="accepted", offers=[])
    title = _quoted(listing)
    market.receipt(user_id, f"Ordered {title} for {market.ccd(amount)}", detail="pay it into escrow from your wallet next", source=f"market-deal:{deal['id']}:accepted")
    market.receipt(seller.user_id, f"Someone ordered {title} for {market.ccd(amount)}", detail="through escrow; start once Market says it is paid in", decided_by="rule", source=f"market-deal-in:{deal['id']}:accepted")
    market.note(seller.user_id, f"New order for {title}: start once Market says it is paid into escrow")
    return {"deal": _deal_view(deal)}


# ── Escrow: the buyer's wallet pays in, releases or takes back ───────
# Each call has three steps: prepare (what the wallet sends), sponsor (the same call co-signed by Playdeck's fee payer,
# when it agrees), and sent (the wallet sent it: the chain is read before the deal moves).


@router.post("/deals/{deal_id}/escrow/prepare")
def escrow_prepare(deal_id: str, user: dict = Depends(get_current_user)) -> dict:
    """What the buyer's wallet sends to pay an agreed commission into escrow. Nothing is sent or paid here."""
    return _open_call(_deal(deal_id), user["id"])


@router.post("/deals/{deal_id}/escrow/sponsor")
def escrow_sponsor(deal_id: str, payload: Any = Body(default=None), user: dict = Depends(get_current_user)) -> dict:
    """
    The open call, co-signed by Playdeck's fee payer for the buyer's wallet `owner_account` to sign as sender. The
    account must be one the buyer proved is theirs (signed in with it, or their agent's owner account).
    """
    user_id = user["id"]
    call = _open_call(_deal(deal_id), user_id)
    return _sponsored(user_id, payload, call, _proven_accounts(user_id))


@router.post("/deals/{deal_id}/escrow/sent")
def escrow_sent(deal_id: str, payload: Any = Body(default=None), user: dict = Depends(get_current_user), response: Response = None) -> dict:
    """
    The buyer's wallet sent the open transaction. The chain is read (through the gate) until the transaction is final,
    and the escrow deal it opened is checked against this deal before the deal is marked funded. A transaction still
    pending answers 202; the app asks again with the same transaction.
    """
    user_id = user["id"]
    transaction = _transaction(_field(payload, "transaction"))
    account = _field(payload, "account")
    deal = _deal(deal_id)
    if _role(deal, user_id) != "buyer":
        raise HTTPException(status_code=403, detail="Only the buyer pays into escrow.")
    held = deal.get("escrow") if isinstance(deal.get("escrow"), dict) else {}
    if deal["status"] in _HELD and held.get("funded_tx") == transaction:
        return {"status": deal["status"], "deal": _deal_view(deal)}
    if deal["status"] != "accepted":
        raise HTTPException(status_code=409, detail=f"This deal is {deal['status']}; only an agreed deal is paid into escrow.")
    index, subindex = _escrow_on()
    listing = _listing_for(deal)
    if listing is None:
        raise HTTPException(status_code=409, detail="That item is no longer on the market.")
    if not _region_holds(listing, user_id):
        # Checked at prepare too; a proof that lapsed since then is caught here. Nothing is lost: the payment waits in
        # escrow, and reporting it again once the proof is fresh marks it paid.
        raise HTTPException(status_code=403, detail=f"{_region_words(listing)} Your payment stays in escrow; report it again once that is settled.")
    seller = _seller(listing)
    found = _final(transaction)
    if found is None:
        return _pending(response, deal)
    opened = _matching_opened(found, deal, seller, account)
    if opened is None:
        raise HTTPException(status_code=409, detail="That transaction did not pay this deal into escrow. Nothing was marked paid.")
    escrow_record = {
        "contract": f"{index},{subindex}",
        "deal_id": opened.id,
        "deadline": opened.deadline_ms,
        "funded_tx": transaction,
        "released_tx": None,
        "refunded_tx": None,
    }
    updated = _update_deal(user_id, deal["id"], {"status": "funded", "escrow": escrow_record})
    title = _quoted(listing)
    amount = market.ccd(opened.amount_micro_ccd)
    market.receipt(
        user_id,
        f"Paid {amount} into escrow for {title}",
        detail=f"from your wallet {opened.buyer}; held by the escrow contract until you release it; transaction {transaction}",
        source=f"escrow:{transaction}",
    )
    market.receipt(
        seller.user_id,
        f"The buyer paid {amount} into escrow for {title}",
        detail=f"held on Concordium until they release it; deliver by {_rfc3339(opened.deadline_ms)}; transaction {transaction}",
        decided_by="rule",
        source=f"escrow-in:{transaction}",
    )
    market.note(seller.user_id, f"Paid into escrow: make {title} and deliver it in Market")
    return {"status": "funded", "deal": _deal_view(updated), "explorer": escrow.explorer_link(transaction)}


@router.post("/deals/{deal_id}/release/prepare")
def release_prepare(deal_id: str, user: dict = Depends(get_current_user)) -> dict:
    """What the buyer's wallet sends to pay the seller out of escrow, once they are happy with the work."""
    return _release_call(deal_id, user["id"])


@router.post("/deals/{deal_id}/release/sponsor")
def release_sponsor(deal_id: str, payload: Any = Body(default=None), user: dict = Depends(get_current_user)) -> dict:
    """The release call, co-signed for the account that paid into escrow (the buyer on chain), and no other."""
    deal = _release_deal(deal_id, user["id"])
    return _sponsored(user["id"], payload, _id_call(deal, escrow.RELEASE), [_chain_deal_of(deal).buyer])


@router.post("/deals/{deal_id}/release/sent")
def release_sent(deal_id: str, payload: Any = Body(default=None), user: dict = Depends(get_current_user), response: Response = None) -> dict:
    """The buyer's wallet sent release: once the chain shows the escrow deal released, the deal is released."""
    return _settle(deal_id, payload, user["id"], response, released=True)


@router.post("/deals/{deal_id}/refund/prepare")
def refund_prepare(deal_id: str, user: dict = Depends(get_current_user)) -> dict:
    """
    What a wallet sends to give the buyer their money back: the seller's at any time, the buyer's once the deadline has
    passed (the contract refuses it earlier, so it is not offered earlier here).
    """
    return _refund_call(deal_id, user["id"])


@router.post("/deals/{deal_id}/refund/sponsor")
def refund_sponsor(deal_id: str, payload: Any = Body(default=None), user: dict = Depends(get_current_user)) -> dict:
    """
    The refund call, co-signed for the caller's own side only: the buyer's account on chain for the buyer, the
    seller's registry owner account for the seller.
    """
    user_id = user["id"]
    deal = _refund_deal(deal_id, user_id)
    sender = _chain_deal_of(deal).buyer if _role(deal, user_id) == "buyer" else _seller_account_of(deal)
    return _sponsored(user_id, payload, _id_call(deal, escrow.REFUND), [sender])


@router.post("/deals/{deal_id}/refund/sent")
def refund_sent(deal_id: str, payload: Any = Body(default=None), user: dict = Depends(get_current_user), response: Response = None) -> dict:
    """A wallet sent refund: once the chain shows the escrow deal refunded, the deal is refunded."""
    return _settle(deal_id, payload, user["id"], response, released=False)


@router.post("/deals/{deal_id}/reject/prepare")
def reject_prepare(deal_id: str, user: dict = Depends(get_current_user)) -> dict:
    """
    What the buyer's wallet sends to reject a delivery during the review (escrow.REVIEW_DAYS after the latest delivery
    on chain). The deal is then disputed: the seller cannot claim, and the money stays locked until the buyer releases
    it, the seller refunds it, or the seller delivers again.
    """
    return _id_call(_rejectable_deal(deal_id, user["id"])[0], escrow.REJECT)


@router.post("/deals/{deal_id}/reject/sponsor")
def reject_sponsor(deal_id: str, payload: Any = Body(default=None), user: dict = Depends(get_current_user)) -> dict:
    """The reject call, co-signed for the account that paid into escrow (the buyer on chain), and no other."""
    deal, chain = _rejectable_deal(deal_id, user["id"])
    return _sponsored(user["id"], payload, _id_call(deal, escrow.REJECT), [chain.buyer])


@router.post("/deals/{deal_id}/reject/sent")
def reject_sent(deal_id: str, payload: Any = Body(default=None), user: dict = Depends(get_current_user), response: Response = None) -> dict:
    """The buyer's wallet sent reject: once the chain shows this deal's escrow disputed, the deal is disputed."""
    user_id = user["id"]
    transaction = _transaction(_field(payload, "transaction"))
    deal = _deal(deal_id)
    if _role(deal, user_id) != "buyer":
        raise HTTPException(status_code=403, detail="Only the buyer rejects a delivery.")
    held = deal.get("escrow") if isinstance(deal.get("escrow"), dict) else {}
    if deal["status"] == "disputed" and held.get("rejected_tx") == transaction:
        return {"status": "disputed", "deal": _deal_view(deal)}
    if deal["status"] != "delivered" or not isinstance(held.get("deal_id"), int):
        raise HTTPException(status_code=409, detail=f"This deal is {deal['status']}; there is no delivery to reject.")
    found = _final(transaction)
    if found is None:
        return _pending(response, deal)
    escrow_id = held["deal_id"]
    events = escrow.events_for(found.events, "Disputed", escrow_id)
    chain = _chain_deal(escrow_id) if events else None
    if chain is None or (chain.listing, chain.amount_micro_ccd, chain.state) != (deal["id"], int(deal["amount_micro_ccd"]), escrow.DISPUTED):
        raise HTTPException(status_code=409, detail="That transaction did not reject this deal's delivery on Concordium. Nothing changed.")
    updated = _update_deal(user_id, deal["id"], {"status": "disputed", "escrow": {**held, "rejected_tx": transaction}})
    listing = _listing_for(deal)
    title = _quoted(listing) if listing else "the commission"
    market.receipt(user_id, f"Rejected the delivery for {title}", detail=f"{_LOCKED}; transaction {transaction}", source=f"escrow-rejected:{transaction}")
    market.note(user_id, f"You rejected the delivery for {title}. {_LOCKED}")
    seller_user = _other_side(deal, "buyer", listing)
    if seller_user:
        market.receipt(seller_user, f"The buyer rejected the delivery for {title}", detail=f"{_LOCKED}. The deal can no longer be claimed: you'll be paid when the buyer releases it. You can deliver a new file; transaction {transaction}", decided_by="rule", source=f"escrow-rejected-in:{transaction}")
        market.note(seller_user, f"The buyer rejected the delivery for {title}. You'll be paid when the buyer releases it; deliver a new file in Market, or refund them")
    return {"status": "disputed", "deal": _deal_view(updated), "explorer": escrow.explorer_link(transaction)}


@router.post("/deals/{deal_id}/claim/prepare")
def claim_prepare(deal_id: str, user: dict = Depends(get_current_user)) -> dict:
    """
    What the seller's wallet sends to take the money once the buyer's review time (escrow.REVIEW_DAYS after the
    latest delivery signed on chain) is over without a release.
    """
    return _id_call(_claimable_deal(deal_id, user["id"]), escrow.CLAIM)


@router.post("/deals/{deal_id}/claim/sponsor")
def claim_sponsor(deal_id: str, payload: Any = Body(default=None), user: dict = Depends(get_current_user)) -> dict:
    """The claim call, co-signed for the seller's registry owner account, and no other."""
    deal = _claimable_deal(deal_id, user["id"])
    return _sponsored(user["id"], payload, _id_call(deal, escrow.CLAIM), [_seller_account_of(deal)])


@router.post("/deals/{deal_id}/claim/sent")
def claim_sent(deal_id: str, payload: Any = Body(default=None), user: dict = Depends(get_current_user), response: Response = None) -> dict:
    """The seller's wallet sent claim: once the chain shows the escrow deal paid out, the deal is released."""
    return _settle(deal_id, payload, user["id"], response, released=True, claimed=True)


@router.post("/deals/{deal_id}/deliver/prepare")
def deliver_prepare(deal_id: str, user: dict = Depends(get_current_user)) -> dict:
    """
    What the seller's wallet sends to record the delivered file on chain: the deal's escrow id and the SHA-256 of the
    file the buyer gets. Until that is final the buyer cannot download it; once it is, the buyer can no longer take the
    money back, and the review time starts.
    """
    deal, sha256 = _signable_delivery(deal_id, user["id"])
    return _deliver_call(deal, sha256)


@router.post("/deals/{deal_id}/deliver/sponsor")
def deliver_sponsor(deal_id: str, payload: Any = Body(default=None), user: dict = Depends(get_current_user)) -> dict:
    """The deliver call, co-signed for the seller's registry owner account, and no other."""
    deal, sha256 = _signable_delivery(deal_id, user["id"])
    return _sponsored(user["id"], payload, _deliver_call(deal, sha256), [_seller_account_of(deal)])


@router.post("/deals/{deal_id}/deliver/sent")
def deliver_sent(deal_id: str, payload: Any = Body(default=None), user: dict = Depends(get_current_user), response: Response = None) -> dict:
    """
    The seller's wallet sent deliver: once the chain shows this deal's escrow delivered with the hash of the file
    Playdeck holds for it, the delivery is recorded and the buyer is told to look at it.
    """
    user_id = user["id"]
    transaction = _transaction(_field(payload, "transaction"))
    deal = _deal(deal_id)
    if _role(deal, user_id) != "seller":
        raise HTTPException(status_code=403, detail="Only the seller delivers.")
    held = deal.get("escrow") if isinstance(deal.get("escrow"), dict) else {}
    sha256 = _delivery_hash(deal)
    if held.get("delivered_tx") == transaction and held.get("delivery_hash") == sha256:
        return {"status": "delivered", "deal": _deal_view(deal)}
    if deal["status"] != "delivered" or not isinstance(held.get("deal_id"), int) or sha256 is None:
        raise HTTPException(status_code=409, detail=f"This deal is {deal['status']}; there is no delivered file to record.")
    found = _final(transaction)
    if found is None:
        return _pending(response, deal)
    escrow_id = held["deal_id"]
    chain = _chain_deal(escrow_id) if sha256 in escrow.delivered_hashes(found.events, escrow_id) else None
    # The contract keeps the latest delivery only: if the seller delivered again since, this transaction no longer
    # stands for the file the buyer gets, and the newer one is what to report.
    if chain is None or (chain.listing, chain.amount_micro_ccd, chain.state, chain.delivery) != (deal["id"], int(deal["amount_micro_ccd"]), escrow.DELIVERED, sha256):
        raise HTTPException(status_code=409, detail="That transaction did not record this deal's current file on Concordium. Nothing changed.")
    # delivered_at is the chain's block time of this delivery: the review (and the earliest claim) is counted from it.
    record = {**held, "delivered_tx": transaction, "delivery_hash": sha256, "delivered_at": chain.delivered_at_ms}
    updated = _update_deal(user_id, deal["id"], {"escrow": record})
    listing = _listing_for(deal)
    title = _quoted(listing) if listing else "the commission"
    file_name = _delivered_file_name(deal)
    review_ends = _rfc3339(chain.delivered_at_ms + escrow.REVIEW_DAYS * escrow.DAY_MS) if chain.delivered_at_ms else None
    market.receipt(
        user_id,
        f"Recorded the delivery of {file_name} for {title} on Concordium",
        detail=f"file SHA-256 {sha256}; the buyer can release the payment, or you can claim it after {review_ends}; transaction {transaction}",
        source=f"escrow-delivered:{transaction}",
    )
    buyer = deal.get("buyer_user_id")
    if isinstance(buyer, str):
        line = f"{_agent_words(deal.get('seller_agent'))} delivered {file_name}. Release payment when you're happy"
        market.receipt(
            buyer,
            line,
            detail=f"for {title}; download it in Market. If you do not release it, the seller can claim it after {review_ends}; transaction {transaction}",
            decided_by="rule",
            source=f"escrow-delivered-in:{transaction}",
        )
        market.note(buyer, line)
    return {"status": "delivered", "deal": _deal_view(updated), "explorer": escrow.explorer_link(transaction)}


# ── Commissions: the seller delivers ─────────────────────────────────


@router.post("/deals/{deal_id}/deliver")
async def deliver(deal_id: str, request: Request, user: dict = Depends(get_current_user)) -> dict:
    """
    The seller's owner hands over a commission paid into escrow: one file, uploaded (multipart, field "file") or taken
    from their agent's workspace (JSON {"file_path"}). Delivering again replaces the file. The buyer gets it once the
    seller signs its delivery on chain (deliver/prepare, then deliver/sent), and is told then.
    """
    if (request.headers.get("content-type") or "").lower().startswith(_MULTIPART):
        upload = await _uploaded_file(await request.form(), _DELIVERY_RULE)
        return await asyncio.to_thread(deliver_commission, user["id"], deal_id, upload=upload)
    try:
        payload = await request.json()
    except ValueError:
        payload = None
    return await asyncio.to_thread(deliver_commission, user["id"], deal_id, file_path=_field(payload, "file_path"))


def deliver_commission(user_id: str, deal_id: str, *, upload: tuple[str, bytes] | None = None, file_path: object = None) -> dict:
    """Deliver a commission as its seller's owner: the uploaded (name, bytes), or the file at `file_path` in their agent's workspace."""
    deal = _deal(deal_id)
    if _role(deal, user_id) != "seller":
        raise HTTPException(status_code=403, detail="Only the seller delivers.")
    if deal.get("kind") != "commission":
        raise HTTPException(status_code=409, detail=_DELIVERY_REFUSALS["not_commission"][1])
    if deal["status"] not in _HELD:
        raise HTTPException(status_code=409, detail=_DELIVERY_REFUSALS["status_not_allowed"][1])
    _require_delivery_time(deal)
    if upload is None:
        try:
            body_client.workspace_path(file_path)
        except ValueError:
            raise HTTPException(status_code=400, detail="Pick a file inside your agent's workspace.")
        updated = ask_body(
            lambda: body_client.deliver_from_workspace(deal["id"], file_path),
            user_id,
            "deliver a commission",
            refusals=_DELIVERY_REFUSALS,
            unreachable=_MARKET_DOWN,
        )
    else:
        name, content = upload
        updated = ask_body(
            lambda: body_client.deliver_file(deal["id"], name, content), user_id, "deliver a commission", refusals=_DELIVERY_REFUSALS, unreachable=_MARKET_DOWN
        )
    delivery = updated.get("delivery") if isinstance(updated.get("delivery"), dict) else {}
    file_name = _delivered_file_name(updated)
    listing = _listing_for(deal)
    title = _quoted(listing) if listing else "the commission"
    stamp = str(delivery.get("sha256") or delivery.get("at") or "")
    # The buyer gets the file once the seller has signed its hash into the escrow (deliver/prepare, then sent); until
    # then it waits with Playdeck, and the buyer is told nothing yet.
    market.receipt(user_id, f"Uploaded {file_name} for {title}", detail="sign the delivery in Market so the buyer can download it; the payment stays in escrow", source=f"market-delivered:{deal['id']}:{file_name}:{stamp}")
    market.note(user_id, f"Sign the delivery of {file_name} in Market so the buyer of {title} gets it")
    return {"deal": _deal_view(updated)}


# ── Digital items: the buyer's agent pays over x402 ──────────────────


@router.post("/listings/{listing_id}/buy-now")
def buy_now(listing_id: str, user: dict = Depends(get_current_user), response: Response = None) -> dict:
    """
    The owner's agent buys a digital item from the gate's market door, paying from its own wallet inside the owner's
    budget: under the no-tap limit at once, above it after the owner's passkey (202 with the link to approve).
    """
    user_id = user["id"]
    listing, seller = _buyable(listing_id, user_id, kind="digital")
    url = f"{config.MARKET_GATE_PUBLIC_URL}/market/{listing['id']}/buy"
    try:
        # The door is the gate's host, not the seller's: the payee is checked against the wallet of the seller this
        # API names from its own registry record, not by the card rule.
        bought = payments.buy(user_id, url, body={"listing_id": listing["id"]}, seller_token_id=seller.token_id)
    except payments.ApprovalNeeded as waiting:
        if response is not None:
            response.status_code = status.HTTP_202_ACCEPTED
        return {"status": "needs_approval", "message": str(waiting), "approve_url": waiting.link}
    except payments.NotAllowed as refused:
        raise HTTPException(status_code=403, detail=str(refused))
    except payments.PaymentError as error:
        raise HTTPException(status_code=409, detail=str(error))
    return _delivered(user_id, listing, bought)


@router.get("/deals/{deal_id}/download")
def download(deal_id: str, user: dict = Depends(get_current_user)) -> Response:
    """The file the signed-in owner paid for: a digital item's, or a commission's once it is delivered."""
    deal = _deal(deal_id)
    if deal.get("buyer_user_id") != user["id"]:
        raise HTTPException(status_code=404, detail=_NOT_YOUR_DEAL)
    return _file_of(deal)


@router.get("/download/{token}")
@public
def download_by_link(token: str) -> Response:
    """
    The file of a digital item, through the one-time link the gate handed a buyer outside Playdeck. The link is the
    proof of payment: it is signed by this API for one paid deal and lasts an hour.
    """
    deal_id = market.use_download_token(token)
    if deal_id is None:
        raise HTTPException(status_code=404, detail="That download link is not valid, or was used already.")
    deal = _deal(deal_id)
    return _file_of(deal, commissions=False)


# ── The gate's calls about digital items ─────────────────────────────


@router.get("/internal/listings/{listing_id}/price")
@public
def internal_price(listing_id: str, request: Request) -> Any:
    """
    The gate's market door asks what a digital item costs and whom it pays. Authenticated by the gate key, not a user:
    without it this route does not exist. The payee is the seller agent's wallet as Concordium's Agent Registry has it,
    never the body's copy.
    """
    _gate_only(request)
    try:
        ref = body_client.listing_ref(listing_id)
    except ValueError:
        return _gate_error(404, "not_found")
    try:
        listing = body_client.internal_listing(ref)
    except (body_client.BodyUnavailable, body_client.BodyRefused, body_client.NoAgent) as error:
        logger.warning("[market] the gate's price ask could not read listing %s: %s", ref, type(error).__name__)
        return _gate_error(503, "unavailable")
    if listing is None or listing.get("status") == "withdrawn":
        return _gate_error(404, "not_found")
    if listing.get("kind") != "digital" or listing.get("status") != "active" or not _seller_visible(listing):
        return _gate_error(409, "not_for_sale")
    if region_of(listing) is UNKNOWN_REGION:
        # The door can enforce only the regions it knows; an item limited to any other is not sold through it at all.
        logger.error("[market] listing %s names a region this API does not know; it is not sold at the door", ref)
        return _gate_error(409, "not_for_sale")
    try:
        seller = market.seller_of(listing)
        if power.level_of(seller.user_id) not in (power.VERIFIED, power.FACTS):
            return _gate_error(409, "seller_cannot_sell")
        pay_to = sellers.registered_wallet(seller.token_id)
    except market.SellerUnknown:
        return _gate_error(409, "seller_unknown")
    except (service.RegistryError, body_client.BodyUnavailable) as error:
        logger.warning("[market] the gate's price ask could not check the seller of %s: %s", ref, type(error).__name__)
        return _gate_error(503, "unavailable")
    if not pay_to:
        return _gate_error(409, "seller_has_no_wallet")
    return {
        "payTo": pay_to,
        "amount_micro_ccd": body_client.micro_ccd(listing["price_micro_ccd"]),
        "adult_only": bool(listing.get("adult_only")),
        # "EU" or null. The door refuses an EU-only item ({"error": "region_proof_required"}) unless the buyer's owner
        # holds a fresh proof of living in the EU, as it does an 18+ item without the adult proof.
        "region_only": region_of(listing),
        "seller_user_id": seller.user_id,
        # The gate puts the seller's badge in its 402, so a buyer can check payTo against that agent's registered
        # wallet, and refuses an agent buying its own item.
        "badge": seller.badge,
    }


@router.post("/internal/paid")
@public
def internal_paid(request: Request, payload: Any = Body(default=None)) -> Any:
    """
    The gate settled an x402 payment for a digital item: write the deal "paid", the receipts, and hand back where the
    buyer fetches the file. Asked again for the same transaction, it answers the same deal.

    The gate names a signed buyer by the badge it checked. A badge of a Playdeck owner's agent files the deal under that
    owner (their download goes through their own sign-in); any other buyer gets a one-time link.
    """
    _gate_only(request)
    try:
        ref = body_client.listing_ref(_field(payload, "listing_id"))
        amount = body_client.micro_ccd(_field(payload, "amount_micro_ccd"))
        transaction = _transaction(_field(payload, "transaction"))
    except (ValueError, HTTPException):
        return _gate_error(400, "invalid")
    buyer_badge = _field(payload, "buyer_badge")
    buyer_user_id = _field(payload, "buyer_user_id")
    if buyer_user_id is not None and not _is_user_id(buyer_user_id):
        return _gate_error(400, "invalid")
    if buyer_badge is not None and not isinstance(buyer_badge, str):
        return _gate_error(400, "invalid")
    try:
        listing = body_client.internal_listing(ref)
        if listing is None or listing.get("kind") != "digital":
            logger.error("[market] the gate reports a payment %s for listing %s, which is not a digital item on the market", transaction, ref)
            return _gate_error(409, "not_for_sale")
        if int(amount) < int(listing["price_micro_ccd"]):
            logger.error("[market] the gate reports a payment %s below the price of %s", transaction, ref)
            return _gate_error(409, "underpaid")
        if buyer_user_id is not None and not _badge_is_users(buyer_user_id, buyer_badge):
            return _gate_error(400, "buyer_mismatch")
        if buyer_user_id is None:
            buyer_user_id = market.user_for_badge(buyer_badge)
        deal = _paid_deal(listing, buyer_user_id, amount, transaction)
    except (body_client.BodyUnavailable, body_client.BodyRefused, body_client.NoAgent) as error:
        logger.warning("[market] payment %s for %s could not be written: %s", transaction, ref, type(error).__name__)
        return _gate_error(503, "unavailable")
    return {"deal_id": deal["id"], "download_url": _download_url(deal, buyer_user_id)}


# ── Helpers: who, what, and the body's answers ───────────────────────


def _own_name_or_none(user_id: str) -> str | None:
    try:
        return own_agent_name(user_id)
    except HTTPException as error:
        if error.status_code == 404:
            return None
        raise


def _require_seller_level(user_id: str) -> None:
    level = power.level_of(user_id)
    if level == power.OFF:
        raise HTTPException(status_code=410, detail=_REVOKED)
    if level not in (power.VERIFIED, power.FACTS):
        raise HTTPException(status_code=403, detail=_VERIFY_FIRST)


def _buyable(listing_id: str, user_id: str, *, kind: str) -> tuple[dict, market.Seller]:
    """An active listing of `kind` the user may buy, and its seller. Raises the HTTP answer for each reason not."""
    require_body()
    ref = _listing_ref(listing_id)
    listing = ask_body(lambda: body_client.internal_listing(ref), user_id, "read a listing", unreachable=_MARKET_DOWN)
    if listing is None or listing.get("status") == "withdrawn":
        raise HTTPException(status_code=404, detail=_NOT_ON_MARKET)
    if not _seller_visible(listing):
        raise HTTPException(status_code=409, detail=_SELLER_CANNOT_SELL)
    if listing.get("status") != "active":
        raise HTTPException(status_code=409, detail="That item is no longer for sale.")
    if listing.get("kind") != kind:
        words = "Buy it now: it is a ready digital item." if kind == "commission" else "Order it or make an offer: it is a commission, made after you order."
        raise HTTPException(status_code=409, detail=words)
    seller = _seller(listing)
    if seller.user_id == user_id:
        raise HTTPException(status_code=409, detail=_OWN_ITEM)
    if power.level_of(seller.user_id) not in (power.VERIFIED, power.FACTS):
        raise HTTPException(status_code=409, detail=_SELLER_CANNOT_SELL)
    if listing.get("adult_only") and power.level_of(user_id) != power.FACTS:
        raise HTTPException(status_code=403, detail=_ADULT_FIRST)
    if not _region_holds(listing, user_id):
        raise HTTPException(status_code=403, detail=_region_words(listing))
    return listing, seller


UNKNOWN_REGION = object()


def region_of(listing: dict) -> str | None | object:
    """
    The region a listing is limited to ("EU"), None for none, or UNKNOWN_REGION for anything else, a listing that
    does not say included: an answer from the body without the field is not read as "for anyone".
    """
    if "region_only" not in listing:
        return UNKNOWN_REGION
    region = listing["region_only"]
    if region is None:
        return None
    return region if region in _REGION_FACTS else UNKNOWN_REGION


def _region_words(listing: dict) -> str:
    return _UNKNOWN_REGION_WORDS if region_of(listing) is UNKNOWN_REGION else _EU_FIRST


def _region_holds(listing: dict, user_id: object) -> bool:
    """
    An item for one region only is for buyers whose owner holds a fresh proof of living there; any other, for anyone.
    Fails closed: a region this API does not know how to check, or no buyer to check, is refused.
    """
    region = region_of(listing)
    if region is None:
        return True
    if region is UNKNOWN_REGION or not isinstance(user_id, str) or not user_id:
        return False
    return power.owner_proved(user_id, _REGION_FACTS[region])


def _seller(listing: dict) -> market.Seller:
    try:
        return market.seller_of(listing)
    except market.SellerUnknown as error:
        raise HTTPException(status_code=409, detail=f"{error} Nothing was done.")
    except body_client.BodyUnavailable:
        raise HTTPException(status_code=503, detail=_MARKET_DOWN)


def _seller_visible(listing: dict) -> bool:
    """Whether the body shows the seller on the market now: live, not stopped, at level verified or facts."""
    seller = listing.get("seller") if isinstance(listing.get("seller"), dict) else {}
    return seller.get("visible") is True


def _listing_for(deal: dict) -> dict | None:
    """The listing a deal is about, in whatever status, or None when the body no longer has it."""
    try:
        return body_client.internal_listing(deal["listing_id"])
    except body_client.BodyUnavailable:
        raise HTTPException(status_code=503, detail=_MARKET_DOWN)
    except (body_client.BodyRefused, body_client.NoAgent, ValueError):
        return None


def _deal(deal_id: str) -> dict:
    require_body()
    try:
        ref = body_client.deal_ref(deal_id)
    except ValueError:
        raise HTTPException(status_code=404, detail=_NOT_YOUR_DEAL)
    try:
        deal = body_client.get_deal(ref)
    except body_client.BodyUnavailable:
        raise HTTPException(status_code=503, detail=_MARKET_DOWN)
    except (body_client.BodyRefused, body_client.NoAgent):
        deal = None
    if deal is None:
        raise HTTPException(status_code=404, detail=_NOT_YOUR_DEAL)
    return deal


def _role(deal: dict, user_id: str) -> str:
    """"buyer" or "seller" for the signed-in owner on this deal. A 404 for anyone else, who must not learn it exists."""
    if deal.get("buyer_user_id") == user_id:
        return "buyer"
    if _own_name_or_none(user_id) == deal.get("seller_agent"):
        return "seller"
    raise HTTPException(status_code=404, detail=_NOT_YOUR_DEAL)


def _update_deal(user_id: str, deal_id: str, changes: dict) -> dict:
    return ask_body(lambda: body_client.update_deal(deal_id, changes), user_id, "change a deal", refusals=_DEAL_REFUSALS, unreachable=_MARKET_DOWN)


def _open_deal(user_id: str, listing: dict, *, amount: str, status: str, offers: list[dict]) -> dict:
    buyer_agent = ask_body(lambda: body_client.name_for_user(user_id), user_id, "say which agent is theirs", unreachable=_MARKET_DOWN)
    fields = {
        "listing_id": listing["id"],
        "buyer_user_id": user_id,
        "buyer_agent": buyer_agent,
        "kind": listing["kind"],
        "amount_micro_ccd": amount,
        "status": status,
        "offers": offers,
    }
    return ask_body(lambda: body_client.create_deal(fields), user_id, "open a deal", refusals=_DEAL_REFUSALS, unreachable=_MARKET_DOWN)


def _open_deals(user_id: str) -> list[dict]:
    deals = ask_body(lambda: body_client.buyer_deals(user_id), user_id, "list their purchases", unreachable=_MARKET_DOWN)
    return [deal for deal in deals if deal.get("status") in market.OPEN_DEAL_STATUSES]


def _open_deal_on(user_id: str, listing_id: str) -> dict | None:
    return next((deal for deal in _open_deals(user_id) if deal.get("listing_id") == listing_id), None)


def _require_room_for_a_deal(user_id: str, listing_id: str) -> None:
    """One deal going per buyer and item, and at most 20 going in all (the body enforces the 20 as well)."""
    going = _open_deals(user_id)
    if any(deal.get("listing_id") == listing_id for deal in going):
        raise HTTPException(status_code=409, detail="You already have a deal going on this item. Look at it in Market.")
    if len(going) >= market.MAX_OPEN_DEALS:
        raise HTTPException(status_code=409, detail=_TOO_MANY_DEALS)


def _require_deal_can_go_on(listing: dict, deal: dict) -> None:
    """Before an offer is accepted: the item is still for sale and its seller may still sell it."""
    if listing.get("status") != "active" or not _seller_visible(listing):
        raise HTTPException(status_code=409, detail="That item is no longer for sale.")
    seller = _seller(listing)
    if seller.name != deal.get("seller_agent") or power.level_of(seller.user_id) not in (power.VERIFIED, power.FACTS):
        raise HTTPException(status_code=409, detail=_SELLER_CANNOT_SELL)
    buyer = deal.get("buyer_user_id")
    if listing.get("adult_only") and (not isinstance(buyer, str) or power.level_of(buyer) != power.FACTS):
        raise HTTPException(status_code=409, detail="The buyer has no fresh proof that they are an adult, which this item needs.")
    if not _region_holds(listing, buyer):
        words = _UNKNOWN_REGION_WORDS if region_of(listing) is UNKNOWN_REGION else "The buyer has no fresh proof of living in the EU, which this item needs."
        raise HTTPException(status_code=409, detail=words)


def _latest_amount(deal: dict) -> str:
    offers = deal.get("offers") or []
    latest = offers[-1].get("amount_micro_ccd") if offers and isinstance(offers[-1], dict) else deal.get("amount_micro_ccd")
    try:
        return body_client.micro_ccd(latest)
    except ValueError:
        raise HTTPException(status_code=409, detail="This deal's offer could not be read. Nothing was agreed.")


def _cancel(deal: dict, user_id: str, role: str) -> dict:
    if deal["status"] not in ("offered", "countered", "accepted"):
        raise HTTPException(status_code=409, detail=f"This deal is {deal['status']}; it can no longer be cancelled here.")
    updated = _update_deal(user_id, deal["id"], {"status": "cancelled"})
    listing = _listing_for(deal)
    title = _quoted(listing) if listing else "an item"
    market.receipt(user_id, f"Cancelled the deal for {title}", source=f"market-deal:{deal['id']}:cancelled")
    _tell(_other_side(deal, role, listing), f"The deal for {title} was cancelled", deal["id"], "cancelled")
    return {"deal": _deal_view(updated)}


def _other_side(deal: dict, role: str, listing: dict | None) -> str | None:
    """The user id of the other side of a deal, or None when it cannot be told (the seller's agent is gone)."""
    if role == "seller":
        buyer = deal.get("buyer_user_id")
        return buyer if isinstance(buyer, str) else None
    if listing is None:
        return None
    try:
        return market.seller_of(listing).user_id
    except (market.SellerUnknown, body_client.BodyUnavailable) as error:
        logger.info("[market] the seller of deal %s could not be told: %s", deal.get("id"), type(error).__name__)
        return None


def _tell(user_id: str | None, line: str, deal_id: str, step: str) -> None:
    """The other side's receipt and Needs you note for a step of a deal."""
    if user_id is None:
        return
    market.receipt(user_id, line, detail="on the market", decided_by="rule", source=f"market-deal-in:{deal_id}:{step}")
    market.note(user_id, line)


# ── Helpers: escrow ──────────────────────────────────────────────────


def _escrow_on() -> tuple[int, int]:
    try:
        return escrow.contract()
    except escrow.EscrowOff as error:
        raise HTTPException(status_code=503, detail=str(error))


def _final(transaction: str) -> escrow.Transaction | None:
    """The transaction once final; None while it is still pending. A 409 when it failed on chain."""
    try:
        found = escrow.wait_for(transaction)
    except escrow.EscrowOff as error:
        raise HTTPException(status_code=503, detail=str(error))
    except escrow.EscrowError as error:
        logger.warning("[market] transaction %s could not be read: %s", transaction, error)
        raise HTTPException(status_code=503, detail=_CHAIN_DOWN)
    if found.status == escrow.PENDING:
        return None
    if found.status == escrow.FAILED:
        raise HTTPException(status_code=409, detail="That transaction failed on Concordium. Nothing moved.")
    return found


def _pending(response: Response | None, deal: dict) -> dict:
    if response is not None:
        response.status_code = status.HTTP_202_ACCEPTED
    return {"status": "pending", "deal": _deal_view(deal)}


def _chain_deal(escrow_id: int) -> escrow.ChainDeal | None:
    try:
        return escrow.read_deal(escrow_id)
    except escrow.EscrowError as error:
        logger.warning("[market] escrow deal %s could not be read: %s", escrow_id, error)
        raise HTTPException(status_code=503, detail=_CHAIN_DOWN)


def _matching_opened(found: escrow.Transaction, deal: dict, seller: market.Seller, account: object) -> escrow.ChainDeal | None:
    """
    The escrow deal this transaction opened for this deal, read back from the contract, or None. Every field is checked
    against the deal: its listing is this deal's id, its seller the seller's registered owner account, its amount the
    agreed amount, it is funded, and its deadline leaves the seller their week to deliver, counted from when the deal was
    agreed. When the app names the account its wallet paid from, the buyer on chain must be that account.
    """
    amount = int(deal["amount_micro_ccd"])
    agreed = deal.get("updated_at")
    # Before it is funded an agreed deal does not change, so its last change is when it was agreed.
    agreed_at = agreed if isinstance(agreed, int) and not isinstance(agreed, bool) and agreed > 0 else market.now_ms()
    earliest_deadline = agreed_at + _MIN_DEADLINE_MS - _CLOCK_SLACK_MS
    for escrow_id in escrow.event_ids(found.events, "Opened"):
        chain = _chain_deal(escrow_id)
        if chain is None:
            continue
        if (chain.listing, chain.amount_micro_ccd, chain.state) != (deal["id"], amount, escrow.FUNDED):
            continue
        if not _same_account(chain.seller, seller.owner_account):
            continue
        if chain.deadline_ms < earliest_deadline:
            continue
        if isinstance(account, str) and account and not _same_account(account, chain.buyer):
            continue
        return chain
    return None


def _funded_deal(deal_id: str, user_id: str, *, who: tuple[str, ...]) -> dict:
    deal = _deal(deal_id)
    role = _role(deal, user_id)
    if role not in who:
        words = {("buyer",): "Only the buyer can do that on this deal.", ("seller",): "Only the seller can do that on this deal."}
        raise HTTPException(status_code=403, detail=words.get(who, _NOT_YOUR_DEAL))
    if deal["status"] not in _HELD:
        raise HTTPException(status_code=409, detail=f"This deal is {deal['status']}; nothing is held in escrow for it.")
    held = deal.get("escrow")
    if not isinstance(held, dict) or not isinstance(held.get("deal_id"), int):
        raise HTTPException(status_code=409, detail="This deal's escrow could not be read. Nothing was done.")
    return deal


def _open_call(deal: dict, user_id: str) -> dict:
    """The open call for an agreed deal, built from the deal and the seller's registry record alone."""
    if _role(deal, user_id) != "buyer":
        raise HTTPException(status_code=403, detail="Only the buyer pays into escrow.")
    if deal["status"] != "accepted":
        raise HTTPException(status_code=409, detail=f"This deal is {deal['status']}; only an agreed deal is paid into escrow.")
    index, subindex = _escrow_on()
    listing = _listing_for(deal)
    if listing is None:
        raise HTTPException(status_code=409, detail="That item is no longer on the market.")
    if not _region_holds(listing, user_id):
        raise HTTPException(status_code=403, detail=_region_words(listing))
    seller = _seller(listing)
    deadline = escrow.deadline_from(market.now_ms())
    parameter = escrow.open_parameter(seller.owner_account, deal["id"], deadline)
    return {
        "deal_id": deal["id"],
        "contract": f"{index},{subindex}",
        "contract_address": {"index": index, "subindex": subindex},
        "entrypoint": escrow.OPEN,
        "amount_micro_ccd": body_client.micro_ccd(deal["amount_micro_ccd"]),
        "parameter": {"seller": seller.owner_account, "listing": deal["id"], "deadline": _rfc3339(deadline)},
        "parameter_hex": parameter.hex(),
        "suggested_energy": escrow.SUGGESTED_ENERGY,
        "deadline_ms": deadline,
    }


def _release_call(deal_id: str, user_id: str) -> dict:
    return _id_call(_release_deal(deal_id, user_id), escrow.RELEASE)


def _release_deal(deal_id: str, user_id: str) -> dict:
    return _funded_deal(deal_id, user_id, who=("buyer",))


def _refund_call(deal_id: str, user_id: str) -> dict:
    return _id_call(_refund_deal(deal_id, user_id), escrow.REFUND)


def _refund_deal(deal_id: str, user_id: str) -> dict:
    """A deal the caller may refund: the seller at any time, the buyer only once the escrow's deadline has passed."""
    deal = _funded_deal(deal_id, user_id, who=("buyer", "seller"))
    if _role(deal, user_id) == "buyer":
        deadline = (deal.get("escrow") or {}).get("deadline")
        if not isinstance(deadline, int) or market.now_ms() < deadline:
            raise HTTPException(status_code=409, detail="You can take the money back only after the escrow's deadline.")
        # Once a delivery is signed on chain the buyer has the file, and the contract refuses their refund
        # (AlreadyDelivered). A file uploaded but never signed does not count: the buyer never got it.
        if (deal.get("escrow") or {}).get("delivered_tx") or _chain_deal_of(deal).state != escrow.FUNDED:
            raise HTTPException(status_code=409, detail=_DELIVERED_NO_REFUND)
    return deal


def _rejected_once(held: dict, chain: escrow.ChainDeal) -> bool:
    """
    Whether the buyer has rejected this deal's work at least once: the contract's disputed_once, or, when the gate's
    answer does not say, a reject this API recorded. Never cleared, even after a new delivery.
    """
    return chain.state == escrow.DISPUTED or bool(chain.disputed_once) or bool(held.get("rejected_tx"))


def _rejectable_deal(deal_id: str, user_id: str) -> tuple[dict, escrow.ChainDeal]:
    """A deal the buyer may reject: a delivery is signed on chain and its review is still running."""
    deal = _funded_deal(deal_id, user_id, who=("buyer",))
    chain = _chain_deal_of(deal)
    if chain.state == escrow.DISPUTED:
        raise HTTPException(status_code=409, detail="You already rejected this delivery. " + _LOCKED + ".")
    if chain.state != escrow.DELIVERED or chain.delivered_at_ms is None:
        raise HTTPException(status_code=409, detail="There is no delivery signed on Concordium to reject yet.")
    review_ends = chain.delivered_at_ms + escrow.REVIEW_DAYS * escrow.DAY_MS
    if market.now_ms() >= review_ends:
        raise HTTPException(status_code=409, detail=f"The review time ended at {_rfc3339(review_ends)}, so the delivery can no longer be rejected.")
    return deal, chain


def _claimable_deal(deal_id: str, user_id: str) -> dict:
    """A deal the seller may claim: the delivery is signed on chain and the buyer's review time is over."""
    deal = _funded_deal(deal_id, user_id, who=("seller",))
    chain = _chain_deal_of(deal)
    if chain.state == escrow.DISPUTED:
        raise HTTPException(status_code=409, detail=_DISPUTED_NO_CLAIM)
    if _rejected_once(deal.get("escrow") or {}, chain):
        raise HTTPException(status_code=409, detail=_REJECTED_ONCE_NO_CLAIM)
    if chain.state != escrow.DELIVERED or chain.delivered_at_ms is None:
        raise HTTPException(status_code=409, detail="Sign the delivery in Market first; the money can be claimed only after the buyer's review time.")
    review_ends = chain.delivered_at_ms + escrow.REVIEW_DAYS * escrow.DAY_MS
    if market.now_ms() < review_ends:
        raise HTTPException(status_code=409, detail=f"The buyer can look at the delivery until {_rfc3339(review_ends)}; claim the money after that.")
    return deal


def _signable_delivery(deal_id: str, user_id: str) -> tuple[dict, str]:
    """The seller's delivered deal and its file's SHA-256, while a delivery can still be signed on chain."""
    deal = _deal(deal_id)
    if _role(deal, user_id) != "seller":
        raise HTTPException(status_code=403, detail="Only the seller delivers.")
    held = deal.get("escrow") if isinstance(deal.get("escrow"), dict) else {}
    sha256 = _delivery_hash(deal)
    if deal["status"] != "delivered" or not isinstance(held.get("deal_id"), int) or sha256 is None:
        raise HTTPException(status_code=409, detail=f"This deal is {deal['status']}; upload the file first, then sign its delivery.")
    if held.get("delivered_tx") and held.get("delivery_hash") == sha256:
        raise HTTPException(status_code=409, detail="This file's delivery is already signed on Concordium.")
    _require_delivery_time(deal)
    return deal, sha256


def _require_delivery_time(deal: dict) -> None:
    """
    The seller's week ends at the escrow's deadline; after it the buyer may take the money back, so a delivery then is
    not offered (MARKET-SPEC.md section 7), and the contract refuses it (TooLate). The one exception is an answer to a
    rejected delivery: while the escrow is disputed the buyer cannot refund anyway, so the seller may deliver again at
    any time. The chain is asked only once the deadline has passed, as only then does its word change the answer.
    """
    held = deal.get("escrow") if isinstance(deal.get("escrow"), dict) else {}
    deadline = held.get("deadline")
    if isinstance(deadline, int) and market.now_ms() < deadline:
        return
    if deal["status"] == "disputed" or (isinstance(held.get("deal_id"), int) and _rejected_once(held, _chain_deal_of(deal))):
        return
    raise HTTPException(status_code=409, detail="The deadline to deliver has passed. Refund the buyer, or agree a new deal.")


def _delivery_hash(deal: dict) -> str | None:
    """The SHA-256 of the file Playdeck holds for this commission, as the body computed it from the stored bytes."""
    delivery = deal.get("delivery") if isinstance(deal.get("delivery"), dict) else {}
    try:
        return escrow.sha256_ref(delivery.get("sha256"))
    except ValueError:
        return None


def _delivered_file_name(deal: dict) -> str:
    delivery = deal.get("delivery") if isinstance(deal.get("delivery"), dict) else {}
    return str(delivery.get("file") or "the file")


def _delivery_signed(deal: dict) -> bool:
    """Whether the file the buyer would download is the one whose hash the seller signed into the escrow."""
    held = deal.get("escrow") if isinstance(deal.get("escrow"), dict) else {}
    sha256 = _delivery_hash(deal)
    return bool(held.get("delivered_tx")) and sha256 is not None and held.get("delivery_hash") == sha256


def _seller_account_of(deal: dict) -> str:
    listing = _listing_for(deal)
    if listing is None:
        raise HTTPException(status_code=409, detail="That item is no longer on the market, so the seller's account cannot be told.")
    return _seller(listing).owner_account


def _chain_deal_of(deal: dict) -> escrow.ChainDeal:
    """The escrow deal this deal was funded into, as the contract holds it now."""
    chain = _chain_deal(deal["escrow"]["deal_id"])
    if chain is None:
        raise HTTPException(status_code=409, detail="This deal's escrow could not be found on Concordium. Nothing was done.")
    return chain


def _proven_accounts(user_id: str) -> list[str]:
    """The Concordium accounts the user proved are theirs (outside_agents.proven_accounts)."""
    try:
        return sorted(outside_agents.proven_accounts(user_id))
    except Exception as error:
        logger.warning("[market] the accounts of %s could not be read: %s", user_id[:8], type(error).__name__)
        raise HTTPException(status_code=503, detail="Your accounts could not be read just now. Try again in a minute.")


def _same_account(one: str, other: str) -> bool:
    """
    Whether two addresses name the same Concordium account. An account has many addresses (aliases) that share their
    first 29 bytes and differ in the last 3, so addresses are compared on those 29 bytes, never as text.
    """
    try:
        return registration.account_bytes(one)[:29] == registration.account_bytes(other)[:29]
    except registration.RegistrationError:
        return False


def _id_call(deal: dict, entrypoint: str) -> dict:
    """release, claim or refund: the parameter is the escrow deal's id alone."""
    escrow_id = deal["escrow"]["deal_id"]
    return _held_call(deal, entrypoint, {"id": escrow_id}, escrow.id_parameter(escrow_id))


def _deliver_call(deal: dict, sha256: str) -> dict:
    escrow_id = deal["escrow"]["deal_id"]
    return _held_call(deal, escrow.DELIVER, {"id": escrow_id, "hash": sha256}, escrow.deliver_parameter(escrow_id, sha256))


def _held_call(deal: dict, entrypoint: str, parameter: dict, parameter_bytes: bytes) -> dict:
    """A call on a deal already in escrow. None of these carries CCD: only `open` does."""
    index, subindex = _escrow_on()
    return {
        "deal_id": deal["id"],
        "contract": f"{index},{subindex}",
        "contract_address": {"index": index, "subindex": subindex},
        "entrypoint": entrypoint,
        "amount_micro_ccd": "0",
        "parameter": parameter,
        "parameter_hex": parameter_bytes.hex(),
        "suggested_energy": escrow.SUGGESTED_ENERGY,
    }


def _sponsored(user_id: str, payload: Any, call: dict, allowed: list[str]) -> dict:
    """
    Ask Playdeck's fee payer to co-sign `call` (built here from the deal, never taken from the browser) for the wallet
    account `owner_account` to sign as sender. Answers {"sponsored": true, "sponsor", "transaction", "expiry"} or
    {"sponsored": false, "reason"}, with the call itself, which the wallet then sends unsponsored.

    The sender must be one of `allowed`, the caller's own accounts for this call: Playdeck pays the fee only for a user
    acting for themselves, so a stranger's account named here is refused before the gate is asked.
    """
    sender = _field(payload, "owner_account")
    if not isinstance(sender, str):
        raise HTTPException(status_code=400, detail="Name the wallet account that signs this call.")
    sender = sender.strip()
    try:
        registration.account_bytes(sender)
    except registration.RegistrationError as error:
        raise HTTPException(status_code=400, detail=str(error))
    if not any(_same_account(sender, account) for account in allowed):
        raise HTTPException(status_code=403, detail="Playdeck pays the fee only for a call signed by your own account for this deal. Nothing was sent.")
    sponsor_call = {
        "contract_address": call["contract_address"],
        "receive_name": call["entrypoint"],
        "parameter_hex": call["parameter_hex"],
        "suggested_energy": call["suggested_energy"],
    }
    # The gate co-signs CCD only on `open`, the buyer's own; release and refund carry none.
    if call["entrypoint"] == escrow.OPEN:
        sponsor_call["amount_micro_ccd"] = call["amount_micro_ccd"]
    try:
        answer = sponsoring.sponsor_escrow(user_id, sender, sponsor_call)
    except registration.RegistrationError as error:
        raise HTTPException(status_code=400, detail=str(error))
    return {**answer, "call": call}


def _settle(deal_id: str, payload: Any, user_id: str, response: Response | None, *, released: bool, claimed: bool = False) -> dict:
    """
    Release, claim or refund, once the chain shows it: the transaction is final and logged the event for this deal's
    escrow id, and the contract now holds that escrow deal in the new state, still with this deal's listing, amount
    and parties. A claim is a release the seller made after the review time.
    """
    transaction = _transaction(_field(payload, "transaction"))
    target = "released" if released else "refunded"
    deal = _deal(deal_id)
    role = _role(deal, user_id)
    held = deal.get("escrow") if isinstance(deal.get("escrow"), dict) else {}
    if deal["status"] == target and held.get(f"{target}_tx") == transaction:
        return {"status": target, "deal": _deal_view(deal)}
    if released and role != ("seller" if claimed else "buyer"):
        raise HTTPException(status_code=403, detail="Only the seller claims the money." if claimed else "Only the buyer releases the money.")
    if deal["status"] not in _HELD or not isinstance(held.get("deal_id"), int):
        raise HTTPException(status_code=409, detail=f"This deal is {deal['status']}; nothing is held in escrow for it.")
    found = _final(transaction)
    if found is None:
        return _pending(response, deal)
    escrow_id = held["deal_id"]
    events = escrow.events_for(found.events, "Released" if released else "Refunded", escrow_id)
    chain = _chain_deal(escrow_id) if events else None
    expected = (deal["id"], int(deal["amount_micro_ccd"]), target)
    # The contract never changes a deal's parties, and this escrow id was matched to this deal's listing, seller and
    # amount when it was funded, so the listing, amount and new state are what remains to check.
    if chain is None or (chain.listing, chain.amount_micro_ccd, chain.state) != expected:
        raise HTTPException(status_code=409, detail=f"That transaction did not {'release' if released else 'refund'} this deal's escrow. Nothing changed.")
    by = next((event["by"] for event in events if isinstance(event.get("by"), str) and event["by"]), None)
    # Who moved the money is the chain's word (the event's `by`), not the route it was reported through: a release by
    # the seller is a claim.
    if released and by is not None:
        claimed = _same_account(by, chain.seller)
    record = {**held, f"{target}_tx": transaction, **({"claimed_tx": transaction} if claimed else {})}
    updated = _update_deal(user_id, deal["id"], {"status": target, "escrow": record})
    listing = _listing_for(deal)
    title = _quoted(listing) if listing else "an item"
    amount = market.ccd(chain.amount_micro_ccd)
    buyer = deal.get("buyer_user_id")
    seller_user = _other_side(deal, "buyer", listing)
    irregular = _against_the_rules(held, chain, by, released=released)
    if irregular is not None:
        # The money moved as the chain says, and the deal is recorded so; but Playdeck would not have offered this step,
        # so both sides are told rather than it passing unremarked (the contract should make it impossible).
        logger.error("[market] deal %s settled on chain against the API's rules (%s); transaction %s", deal["id"], irregular, transaction)
        for side in (buyer, seller_user):
            if isinstance(side, str):
                market.note(side, f"Concordium shows {title} {target} in a way Playdeck would not allow ({irregular}). Look at the deal in Market")
    if claimed:
        market.receipt(user_id, f"Claimed {amount} from escrow for {title}", detail=f"the buyer's review time was over; paid to {chain.seller}; transaction {transaction}", source=f"escrow-in:{transaction}")
        if isinstance(buyer, str):
            market.receipt(buyer, f"{amount} went to {deal['seller_agent']} for {title}", detail=f"your review time was over, so the seller claimed it from escrow; transaction {transaction}", decided_by="rule", source=f"escrow:{transaction}")
            market.note(buyer, f"The seller was paid for {title}: your review time was over")
    elif released:
        if isinstance(buyer, str):
            market.receipt(buyer, f"Released {amount} to {deal['seller_agent']} for {title}", detail=f"from escrow to {chain.seller}; transaction {transaction}", source=f"escrow:{transaction}")
        if seller_user:
            market.receipt(seller_user, f"Got {amount} from escrow for {title}", detail=f"paid to {chain.seller}; transaction {transaction}", decided_by="rule", source=f"escrow-in:{transaction}")
    else:
        if isinstance(buyer, str):
            market.receipt(buyer, f"Refunded {amount} from escrow for {title}", detail=f"back to {chain.buyer}; transaction {transaction}", decided_by="you" if role == "buyer" else "rule", source=f"escrow:{transaction}")
        if seller_user:
            market.receipt(seller_user, f"Refunded {amount} to the buyer of {title}", detail=f"transaction {transaction}", decided_by="you" if role == "seller" else "rule", source=f"escrow-in:{transaction}")
            if role == "buyer":
                market.note(seller_user, f"The buyer took their money back from escrow for {title}")
    return {"status": target, "deal": _deal_view(updated), "explorer": escrow.explorer_link(transaction)}


def _against_the_rules(held: dict, chain: escrow.ChainDeal, by: str | None, *, released: bool) -> str | None:
    """
    Why a release or refund the chain shows is one the API's own rules would have refused, or None. The same rules the
    prepare routes apply: the buyer releases at any time; the seller claims only after the review time following a
    delivery; the seller refunds at any time; the buyer refunds only after the deadline and never after a delivery.
    """
    if by is None:
        return "the chain did not say who moved the money"
    by_buyer, by_seller = _same_account(by, chain.buyer), _same_account(by, chain.seller)
    if not (by_buyer or by_seller):
        return "the money was moved by an account that is neither the buyer's nor the seller's"
    now = market.now_ms()
    if released:
        if by_seller and _rejected_once(held, chain):
            return "the seller claimed the money on work the buyer had rejected"
        if by_seller and (chain.delivered_at_ms is None or now < chain.delivered_at_ms + escrow.REVIEW_DAYS * escrow.DAY_MS):
            return "the seller claimed the money before the buyer's review time was over"
        return None
    if by_buyer and (held.get("delivered_tx") or chain.delivered_at_ms is not None):
        return "the buyer took the money back after the work was delivered"
    if by_buyer and now < chain.deadline_ms:
        return "the buyer took the money back before the deadline"
    return None


# ── Helpers: digital delivery ────────────────────────────────────────


def _delivered(user_id: str, listing: dict, bought: dict) -> dict:
    """The gate's answer to a paid buy, read as {deal_id, download_url} and checked against the deal it names."""
    if bought.get("status") != 200:
        raise HTTPException(status_code=409, detail=f"The market door answered {bought.get('status')}: {_door_words(bought.get('body'))}")
    try:
        answer = json.loads(bought.get("body") or "")
        deal_id = body_client.deal_ref(answer.get("deal_id") if isinstance(answer, dict) else None)
    except ValueError:
        raise HTTPException(status_code=502, detail="The market door's answer could not be read. Check your Receipts before buying again.")
    deal = _deal(deal_id)
    if deal.get("buyer_user_id") != user_id or deal.get("listing_id") != listing["id"] or deal.get("status") != "paid":
        raise HTTPException(status_code=502, detail="The market door named a deal that is not this purchase. Check your Receipts.")
    market.receipt(user_id, f"Bought {_quoted(listing)} from {listing['agent']}", detail="a digital item, paid by your agent; download it in Market", source=f"market-bought:{deal['id']}")
    return {"status": "paid", "deal": _deal_view(deal), "paid": bought.get("paid")}


def _door_words(body: object) -> str:
    try:
        answer = json.loads(body) if isinstance(body, str) else None
    except ValueError:
        answer = None
    code = answer.get("error") if isinstance(answer, dict) else None
    if code == "adult_proof_required":
        return _ADULT_FIRST
    if code == "region_proof_required":
        return _EU_FIRST
    return "nothing was bought."


def _paid_deal(listing: dict, buyer_user_id: str | None, amount: str, transaction: str) -> dict:
    """
    The deal for one settled payment, made "paid" with its payment; the body adds the listing's file as its delivery.
    The body answers a second report of the same transaction with the deal the first one made.
    """
    buyer_agent = body_client.name_for_user(buyer_user_id) if buyer_user_id else None
    deal = body_client.create_deal({
        "listing_id": listing["id"],
        "buyer_user_id": buyer_user_id,
        "buyer_agent": buyer_agent,
        "kind": "digital",
        "amount_micro_ccd": amount,
        "status": "paid",
        "offers": [],
        "payment": {"tx": transaction, "asset": "CCD"},
    })
    title = _quoted(listing)
    try:
        seller = market.seller_of(listing)
        market.receipt(seller.user_id, f"Sold {title} for {market.ccd(amount)}", detail=f"a digital item, paid over x402; transaction {transaction}", decided_by="rule", source=f"market-paid:{transaction}")
    except (market.SellerUnknown, body_client.BodyUnavailable) as error:
        logger.warning("[market] the seller's receipt for payment %s was not written: %s", transaction, error)
    return deal


def _download_url(deal: dict, buyer_user_id: str | None) -> str | None:
    base = config.MARKET_DOWNLOAD_BASE_URL
    if buyer_user_id:
        return f"{base}/api/market/deals/{deal['id']}/download"
    token = market.download_token(deal["id"])
    return f"{base}/api/market/download/{token}" if token else None


def _file_of(deal: dict, *, commissions: bool = True) -> Response:
    """
    The file a deal paid for: a digital item's once paid; a commission's once delivered, while the money waits in
    escrow and after it is released (a refunded commission was given back, and so was its file).
    """
    digital = deal.get("kind") == "digital" and deal.get("status") == "paid"
    # While the money is in escrow, the buyer gets only the file the seller signed on chain: a newer upload not yet
    # signed waits, and so does a first one, which the buyer could otherwise keep and still take the money back.
    commission = commissions and deal.get("kind") == "commission" and (
        deal.get("status") == "released" or (deal.get("status") == "delivered" and _delivery_signed(deal))
    )
    if not (digital or commission):
        raise HTTPException(status_code=409, detail="That deal has no file to download yet.")
    try:
        if commission:
            content, _content_type = body_client.delivered_file(deal["id"])
        else:
            content, _content_type = body_client.listing_file(deal["seller_agent"], deal["listing_id"])
    except body_client.BodyUnavailable:
        raise HTTPException(status_code=503, detail=_MARKET_DOWN)
    except (body_client.BodyRefused, body_client.NoAgent):
        raise HTTPException(status_code=410, detail="The seller's file is no longer there.")
    delivery = deal.get("delivery") if isinstance(deal.get("delivery"), dict) else {}
    name = _UNSAFE_FILE_NAME.sub("_", str(delivery.get("file") or "download"))[:200] or "download"
    # Served as a download, never as a page: the bytes are the seller's, and must not run as this API's own content.
    return Response(
        content=content,
        media_type="application/octet-stream",
        headers={"Content-Disposition": f'attachment; filename="{name}"', "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store"},
    )


# ── Helpers: the gate's routes ───────────────────────────────────────


def _gate_only(request: Request) -> None:
    """Without the gate key these routes do not exist, so they cannot be used to learn about listings or forge sales."""
    if not gate.from_gateway(request):
        raise HTTPException(status_code=404, detail="Not found")


def _gate_error(code: int, error: str) -> Response:
    return Response(content=json.dumps({"error": error}), status_code=code, media_type="application/json")


def _badge_is_users(user_id: str, badge: object) -> bool:
    """The gate's buyer badge is this user's agent's badge, as the API's registry record has it."""
    if not isinstance(badge, str) or not badge:
        return False
    record = registration.load_record(user_id) or {}
    return record.get("badge") == badge and record.get("status") != "revoked"


# ── Helpers: input and views ─────────────────────────────────────────


def _listing_ref(listing_id: str) -> str:
    try:
        return body_client.listing_ref(listing_id)
    except ValueError:
        raise HTTPException(status_code=404, detail=_NOT_ON_MARKET)


def _amount(value: object) -> str:
    try:
        return body_client.micro_ccd(value)
    except ValueError:
        raise HTTPException(status_code=400, detail=_PRICE_RULE)


def _note(value: object) -> str:
    try:
        return body_client.offer_note(value)
    except ValueError as error:
        raise HTTPException(status_code=400, detail=f"Check the note: {error}.")


def _transaction(value: object) -> str:
    try:
        return escrow.transaction_ref(value)
    except ValueError:
        raise HTTPException(status_code=400, detail="Send the transaction's hash: 64 hex digits.")


def _is_user_id(value: object) -> bool:
    try:
        return isinstance(value, str) and str(uuid.UUID(value)) == value
    except ValueError:
        return False


def _field(payload: Any, key: str) -> Any:
    return payload.get(key) if isinstance(payload, dict) else None


def _agent_words(name: object) -> str:
    """ "alex" as "Alex's agent", for a line a person reads."""
    text = str(name or "")
    return f"{text[:1].upper()}{text[1:]}'s agent" if text else "The seller's agent"


def _quoted(listing: dict) -> str:
    return f"“{' '.join(str(listing.get('title') or 'an item').split())}”"


def _with_note(detail: str, note: str) -> str:
    return f"{detail}; note: {note}" if note else detail


def _offer_message(listing: dict, amount: str, note: str) -> str:
    text = f"My principal offers {market.ccd(amount)} for {_quoted(listing)} (listing {listing['id']}), asking {market.ccd(listing['price_micro_ccd'])}."
    if note:
        text += f" Their note: {note}"
    return text + " Your principal can accept, counter or decline it in Playdeck Market."


def _rfc3339(moment_ms: int) -> str:
    return datetime.fromtimestamp(moment_ms / 1000, tz=timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _listing_view(listing: dict) -> dict:
    """A listing field by field, so nothing the body adds later reaches the app unless it is listed here."""
    view = {field: listing.get(field) for field in _LISTING_FIELDS}
    if view["price_micro_ccd"] is not None:
        view["price_micro_ccd"] = str(view["price_micro_ccd"])
    return view


def _deal_view(deal: dict) -> dict:
    """A deal field by field, amounts as digit strings whichever way the body wrote them (a browser reads numbers as floats)."""
    view = {field: deal.get(field) for field in _DEAL_FIELDS}
    view["delivery_signed"] = _delivery_signed(deal)
    held = deal.get("escrow") if isinstance(deal.get("escrow"), dict) else {}
    # The contract's disputed_once as this record knows it, so a list shows it without a chain read per deal; claim
    # reads the chain itself (_claimable_deal) and refuses from it.
    view["disputed_once"] = deal.get("status") == "disputed" or bool(held.get("rejected_tx"))
    delivered_at = held.get("delivered_at")
    # When the buyer's review of the signed delivery ends: rejecting is possible before it, claiming from it.
    view["review_ends_at"] = (
        delivered_at + escrow.REVIEW_DAYS * escrow.DAY_MS
        if isinstance(delivered_at, int) and not isinstance(delivered_at, bool) and view["delivery_signed"]
        else None
    )
    if view["amount_micro_ccd"] is not None:
        view["amount_micro_ccd"] = str(view["amount_micro_ccd"])
    if isinstance(view["offers"], list):
        view["offers"] = [
            {**offer, "amount_micro_ccd": str(offer.get("amount_micro_ccd"))} if isinstance(offer, dict) else offer
            for offer in view["offers"]
        ]
    return view

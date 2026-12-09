"""
The parts under Playdeck Market: escrow parameters and chain reads (agent/concordium/escrow.py), the body's market calls
(agent/body_client.py), and who a seller is, notes and download links (agent/market.py).
"""

from __future__ import annotations

import struct

import httpx
import pytest

import config
from agent import body_client, market
from agent.concordium import escrow, registration

from tests.test_market import BODY_URL, BUYER, SELLER, SELLER_ACCOUNT, _account, _listing

GATE_URL = "https://gate.internal"


# ── Escrow parameters ────────────────────────────────────────────────


def test_open_parameter_is_the_contracts_serial_form():
    parameter = escrow.open_parameter(SELLER_ACCOUNT, "dl_0123456789abcdef", 1_766_000_000_000)
    account = registration.account_bytes(SELLER_ACCOUNT)
    assert len(account) == 32
    assert parameter[:32] == account
    assert parameter[32:36] == (19).to_bytes(4, "little")
    assert parameter[36:55] == b"dl_0123456789abcdef"
    assert parameter[55:] == (1_766_000_000_000).to_bytes(8, "little")
    assert len(parameter) == 63


def test_open_parameter_refuses_what_the_contract_would():
    with pytest.raises(ValueError):
        escrow.open_parameter(SELLER_ACCOUNT, "x" * 65, 1)
    with pytest.raises(ValueError):
        escrow.open_parameter(SELLER_ACCOUNT, "", 1)
    with pytest.raises(ValueError):
        escrow.open_parameter(SELLER_ACCOUNT, "dl_1", True)
    with pytest.raises(registration.RegistrationError):
        escrow.open_parameter(SELLER_ACCOUNT[:-1] + ("2" if SELLER_ACCOUNT[-1] != "2" else "3"), "dl_1", 1)


def test_the_deadline_is_the_same_for_calls_built_moments_apart():
    week = escrow.DEADLINE_DAYS * escrow.DAY_MS
    start = 1_766_000_000_000 - (1_766_000_000_000 % escrow.DEADLINE_STEP_MS) + 1
    prepared = escrow.deadline_from(start)
    assert escrow.deadline_from(start + 2_000) == prepared
    assert prepared % escrow.DEADLINE_STEP_MS == 0
    assert start + week <= prepared < start + week + escrow.DEADLINE_STEP_MS
    assert escrow.deadline_from(start - 1) == start - 1 + week


def test_id_parameter_is_a_little_endian_u64():
    assert escrow.id_parameter(7) == struct.pack("<Q", 7)
    for bad in (-1, 2**64, True, "7"):
        with pytest.raises(ValueError):
            escrow.id_parameter(bad)


@pytest.mark.parametrize(("setting", "address"), [("13001,0", (13001, 0)), ("1,2", (1, 2))])
def test_the_contract_setting_is_read_as_an_address(monkeypatch, setting, address):
    monkeypatch.setattr(config, "ESCROW_CONTRACT", setting)
    assert escrow.contract() == address


@pytest.mark.parametrize("setting", ["", "13001", "<13001,0>", "a,b"])
def test_without_a_usable_contract_setting_escrow_is_off(monkeypatch, setting):
    monkeypatch.setattr(config, "ESCROW_CONTRACT", setting)
    with pytest.raises(escrow.EscrowOff):
        escrow.contract()


def test_transaction_hashes_are_held_to_their_form():
    assert escrow.transaction_ref("AB" * 32) == "ab" * 32
    for bad in ("ab" * 31, "zz" * 32, None, "../" * 22):
        with pytest.raises(ValueError):
            escrow.transaction_ref(bad)


# ── Reading the chain through the gate ───────────────────────────────


@pytest.fixture
def gate(monkeypatch):
    answers: dict[str, httpx.Response] = {}
    monkeypatch.setattr(config, "CONCORDIUM_GATEWAY_URL", GATE_URL)
    monkeypatch.setattr(config, "CONCORDIUM_GATE_KEY", "k")
    monkeypatch.setattr(config, "ESCROW_CONTRACT", "13001,0")

    def get(url, **_kwargs):
        return answers.get(url.removeprefix(GATE_URL), httpx.Response(404))

    monkeypatch.setattr(escrow.httpx, "get", get)
    return answers


def test_a_chain_deal_is_read_with_amounts_and_moments_in_either_form(gate):
    gate["/internal/escrow/deals/7"] = httpx.Response(200, json={"id": "7", "buyer": "b", "seller": "s", "amount_micro_ccd": "40000000", "listing": "dl_1", "deadline": "2025-12-20T00:00:00Z", "state": "Funded"})
    deal = escrow.read_deal(7)
    assert deal == escrow.ChainDeal(7, "b", "s", 40_000_000, "dl_1", 1_766_188_800_000, escrow.FUNDED)
    assert escrow.read_deal(8) is None


@pytest.mark.parametrize(
    "answer",
    [
        {"id": 7, "buyer": "b", "seller": "s", "amount_micro_ccd": 1.5, "listing": "l", "deadline": 1, "state": "Funded"},
        {"id": 7, "buyer": "b", "seller": "s", "amount_micro_ccd": "1", "listing": "l", "deadline": "2025-12-20T00:00:00", "state": "Funded"},
        {"id": 7, "buyer": "b", "seller": "s", "amount_micro_ccd": "1", "listing": "l", "deadline": 1, "state": "Gone"},
        {"id": 6, "buyer": "b", "seller": "s", "amount_micro_ccd": "1", "listing": "l", "deadline": 1, "state": "Funded"},
        # Delivered without its time or hash, or with one and not the other, or with a hash that is not a SHA-256.
        {"id": 7, "buyer": "b", "seller": "s", "amount_micro_ccd": "1", "listing": "l", "deadline": 1, "state": "delivered", "delivered_at": None, "delivery": None},
        {"id": 7, "buyer": "b", "seller": "s", "amount_micro_ccd": "1", "listing": "l", "deadline": 1, "state": "funded", "delivered_at": 5, "delivery": None},
        {"id": 7, "buyer": "b", "seller": "s", "amount_micro_ccd": "1", "listing": "l", "deadline": 1, "state": "delivered", "delivered_at": 5, "delivery": "ab"},
        {"id": 7, "buyer": "b", "seller": "s", "amount_micro_ccd": "1", "listing": "l", "deadline": 1, "state": "delivered", "delivered_at": "soon", "delivery": "ab" * 32},
    ],
)
def test_a_chain_deal_not_in_the_agreed_form_is_an_error_not_a_deal(gate, answer):
    gate["/internal/escrow/deals/7"] = httpx.Response(200, json=answer)
    with pytest.raises(escrow.EscrowError):
        escrow.read_deal(7)


def test_a_transaction_the_node_has_not_seen_yet_is_pending(gate):
    assert escrow.read_transaction("ab" * 32) == escrow.Transaction(escrow.PENDING, [])


def test_wait_for_reads_until_final_and_gives_up_pending(gate):
    path = "/internal/escrow/tx/" + "ab" * 32
    naps: list[float] = []
    assert escrow.wait_for("ab" * 32, attempts=3, sleep=naps.append).status == escrow.PENDING
    assert naps == [2.0, 2.0]
    gate[path] = httpx.Response(200, json={"status": "finalized", "events": [{"type": "Opened", "id": 3}]})
    assert escrow.wait_for("ab" * 32, sleep=naps.append).events == [{"type": "Opened", "id": 3}]


def test_a_gate_that_cannot_be_reached_is_an_escrow_error(monkeypatch, gate):
    def down(*_args, **_kwargs):
        raise httpx.ConnectError("refused")

    monkeypatch.setattr(escrow.httpx, "get", down)
    with pytest.raises(escrow.EscrowError):
        escrow.read_transaction("ab" * 32)


def test_without_a_gate_escrow_is_off(monkeypatch):
    monkeypatch.setattr(config, "CONCORDIUM_GATEWAY_URL", "")
    with pytest.raises(escrow.EscrowOff):
        escrow.read_deal(1)


def test_event_ids_takes_only_this_contracts_events_of_that_name(monkeypatch):
    monkeypatch.setattr(config, "ESCROW_CONTRACT", "13001,0")
    events = [
        {"type": "Opened", "id": 1},
        {"tag": "opened", "id": "2", "contract": {"index": 13001, "subindex": 0}},
        {"type": "Opened", "id": 3, "contract": "<999,0>"},
        {"type": "Released", "id": 4},
        {"type": "Opened", "id": -1},
    ]
    assert escrow.event_ids(events, "Opened") == [1, 2]
    assert escrow.event_ids(events, "Released") == [4]


# ── The body's market calls ──────────────────────────────────────────


@pytest.fixture
def body(monkeypatch):
    seen: list[tuple] = []
    answers: dict[tuple[str, str], httpx.Response] = {}
    monkeypatch.setattr(config, "AGENTS_BODY_URL", BODY_URL)
    monkeypatch.setattr(config, "AGENTS_BODY_KEY", "key")

    def request(method, url, json=None, content=None, headers=None, **_kwargs):
        path = url.removeprefix(BODY_URL)
        seen.append((method, path, json, content, (headers or {}).get("Content-Type")))
        return answers.get((method, path.split("?")[0]), httpx.Response(404))

    monkeypatch.setattr(body_client.httpx, "request", request)
    return {"seen": seen, "answers": answers}


def test_a_listing_comes_back_bare_or_under_its_name(body):
    listing = _listing()
    body["answers"][("GET", f"/market/listings/{listing['id']}")] = httpx.Response(200, json=listing)
    assert body_client.market_listing(listing["id"]) == listing
    body["answers"][("GET", f"/market/listings/{listing['id']}")] = httpx.Response(200, json={"listing": listing})
    assert body_client.market_listing(listing["id"]) == listing
    body["answers"][("GET", f"/market/listings/{listing['id']}")] = httpx.Response(200, json={"title": "no id"})
    with pytest.raises(body_client.BodyUnavailable):
        body_client.market_listing(listing["id"])


def test_an_unknown_listing_is_none_and_a_malformed_id_is_never_sent(body):
    assert body_client.market_listing("lst_0000000000000000") is None
    for bad in ("lst_../../x", "LST_0000000000000000", "lst_000"):
        with pytest.raises(ValueError):
            body_client.market_listing(bad)
    assert len(body["seen"]) == 1


def test_the_market_query_is_built_from_checked_parts(body):
    body["answers"][("GET", "/market/listings")] = httpx.Response(200, json={"listings": [], "cursor": ""})
    assert body_client.market_listings(q="logo&x=1", category="agent-services", max_price_micro_ccd="5", limit=10) == {"listings": [], "cursor": None}
    path = body["seen"][-1][1]
    assert httpx.URL(path).params["q"] == "logo&x=1" and httpx.URL(path).params["max_price"] == "5"
    with pytest.raises(ValueError):
        body_client.market_listings(category="bikes")
    with pytest.raises(ValueError):
        body_client.market_listings(kind="physical")
    with pytest.raises(ValueError):
        body_client.market_listings(limit=500)


def test_a_photo_goes_as_raw_bytes_with_its_type(body):
    body["answers"][("POST", "/internal/agents/alex/market/listings/lst_0000000000000001/photos")] = httpx.Response(201, json={"photo_id": "ph_0000000000000002"})
    assert body_client.add_listing_photo("alex", "lst_0000000000000001", b"\x89PNG", "image/png; charset=binary") == "ph_0000000000000002"
    assert body["seen"][-1][3:] == (b"\x89PNG", "image/png")
    with pytest.raises(ValueError):
        body_client.add_listing_photo("alex", "lst_0000000000000001", b"<svg/>", "image/svg+xml")
    with pytest.raises(ValueError):
        body_client.add_listing_photo("alex", "lst_0000000000000001", b"x" * (body_client.MAX_PHOTO_BYTES + 1), "image/png")


def test_the_internal_listing_carries_the_sellers_user_and_a_missing_one_is_none(body):
    listing = {**_listing(), "seller": {"agent": "alex", "user_id": SELLER, "visible": True}}
    body["answers"][("GET", f"/internal/market/listings/{listing['id']}")] = httpx.Response(200, json=listing)
    assert body_client.internal_listing(listing["id"])["seller"]["user_id"] == SELLER
    body["answers"][("GET", f"/internal/market/listings/{listing['id']}")] = httpx.Response(404, json={"error": "listing_not_found"})
    assert body_client.internal_listing(listing["id"]) is None


def test_a_market_404_with_a_reason_is_a_refusal_and_a_bare_404_is_no_agent(body):
    path = "/internal/agents/alex/market/listings/lst_0000000000000001"
    body["answers"][("PATCH", path)] = httpx.Response(404, json={"error": "listing_not_found"})
    with pytest.raises(body_client.BodyRefused) as refused:
        body_client.update_listing("alex", "lst_0000000000000001", {"status": "withdrawn"})
    assert (refused.value.status, refused.value.code) == (404, "listing_not_found")
    body["answers"][("PATCH", path)] = httpx.Response(404)
    with pytest.raises(body_client.NoAgent):
        body_client.update_listing("alex", "lst_0000000000000001", {"status": "withdrawn"})
    body["answers"][("PATCH", path)] = httpx.Response(415, json={"error": "photo_type_invalid"})
    with pytest.raises(body_client.BodyRefused):
        body_client.update_listing("alex", "lst_0000000000000001", {"status": "withdrawn"})


def test_removing_a_listing_reads_the_bodys_deleted_and_a_gone_one_is_false(body):
    path = "/internal/agents/alex/market/listings/lst_0000000000000001"
    body["answers"][("DELETE", path)] = httpx.Response(200, json={"id": "lst_0000000000000001", "deleted": True})
    assert body_client.delete_listing("alex", "lst_0000000000000001") is True
    body["answers"][("DELETE", path)] = httpx.Response(404, json={"error": "listing_not_found"})
    assert body_client.delete_listing("alex", "lst_0000000000000001") is False


def test_a_delivered_file_goes_as_bytes_with_its_name_percent_encoded(body, monkeypatch):
    seen_headers: list[dict] = []

    def request(method, url, json=None, content=None, headers=None, **_kwargs):
        seen_headers.append(headers or {})
        return httpx.Response(200, json={"id": "dl_0000000000000001", "listing_id": "lst_0000000000000001", "status": "delivered"})

    monkeypatch.setattr(body_client.httpx, "request", request)
    deal = body_client.deliver_file("dl_0000000000000001", "logo é (v2).zip", b"zip")
    assert deal["status"] == "delivered"
    assert seen_headers[0]["X-File-Name"] == "logo%20_%20_v2_.zip" and seen_headers[0]["Content-Type"] == "application/octet-stream"
    assert seen_headers[0]["Authorization"] == "Bearer key"
    with pytest.raises(ValueError):
        body_client.deliver_file("dl_0000000000000001", "a.zip", b"")
    with pytest.raises(ValueError):
        body_client.deliver_file("dl_0000000000000001", "a.zip", b"x" * (body_client.MAX_DELIVERY_BYTES + 1))


def test_the_agents_computer_failing_a_workspace_delivery_is_a_refusal_not_an_outage(body):
    path = "/internal/market/deals/dl_0000000000000001/delivery/from-workspace"
    body["answers"][("POST", path)] = httpx.Response(502, json={"error": "file_unreadable"})
    with pytest.raises(body_client.BodyRefused) as refused:
        body_client.deliver_from_workspace("dl_0000000000000001", "out/logo.zip")
    assert (refused.value.status, refused.value.code) == (502, "file_unreadable")
    body["answers"][("POST", path)] = httpx.Response(503, json={"error": "computer_unavailable"})
    with pytest.raises(body_client.BodyRefused):
        body_client.deliver_from_workspace("dl_0000000000000001", "out/logo.zip")
    # A 502 that is not the body's own reason is a body that cannot be reached.
    body["answers"][("POST", path)] = httpx.Response(502, text="bad gateway")
    with pytest.raises(body_client.BodyUnavailable):
        body_client.deliver_from_workspace("dl_0000000000000001", "out/logo.zip")
    body["answers"][("POST", path)] = httpx.Response(503, json={"error": "file_unreadable"})
    with pytest.raises(body_client.BodyUnavailable):
        body_client.deliver_from_workspace("dl_0000000000000001", "out/logo.zip")


@pytest.mark.parametrize(("name", "kept"), [("logo-concepts.zip", "logo-concepts.zip"), ("../../etc/passwd", "passwd"), ("C:\\x\\a\"b.zip", "a_b.zip"), ("x" * 200, "x" * 120)])
def test_a_delivered_files_name_is_one_plain_segment(name, kept):
    assert body_client.delivery_name(name) == kept


@pytest.mark.parametrize("name", ["", "..", "///", None, 7])
def test_a_delivered_file_with_no_usable_name_is_refused(name):
    with pytest.raises(ValueError):
        body_client.delivery_name(name)


def test_a_listings_kind_decides_its_file():
    digital = {"title": "Brand pack", "kind": "digital", "category": "design", "price_micro_ccd": "1"}
    assert body_client.listing_fields({**digital, "file_path": "pack.zip"})["region_only"] is None
    assert "file_path" not in body_client.listing_fields({**digital, "category": "agent-services"})
    with pytest.raises(ValueError):
        body_client.listing_fields(digital)
    with pytest.raises(ValueError):
        body_client.listing_fields({**digital, "kind": "commission", "file_path": "pack.zip"})
    assert body_client.listing_fields({**digital, "kind": "commission", "region_only": "EU"})["region_only"] == "EU"
    with pytest.raises(ValueError):
        body_client.listing_fields({**digital, "kind": "commission", "location": "Aarhus"})


def test_a_deal_refusal_is_the_bodys_reason(body):
    body["answers"][("POST", "/internal/market/deals")] = httpx.Response(409, json={"error": "deal_limit"})
    with pytest.raises(body_client.BodyRefused) as refused:
        body_client.create_deal({"listing_id": "lst_0000000000000001"})
    assert refused.value.code == "deal_limit"


@pytest.mark.parametrize(("value", "expected"), [("40000000", "40000000"), (1, "1"), (100_000_000_000, "100000000000")])
def test_micro_ccd_takes_whole_numbers_only(value, expected):
    assert body_client.micro_ccd(value) == expected


@pytest.mark.parametrize("value", ["0", "-1", "01", "1.5", 1.5, True, None, 100_000_000_001, " 1"])
def test_micro_ccd_refuses_anything_else(value):
    with pytest.raises(ValueError):
        body_client.micro_ccd(value)


def test_a_partial_change_checks_only_what_it_names():
    assert body_client.listing_fields({"status": "withdrawn"}, partial=True) == {"status": "withdrawn"}
    assert body_client.listing_fields({"region_only": None}, partial=True) == {"region_only": None}
    with pytest.raises(ValueError):
        body_client.listing_fields({"status": "sold"}, partial=True)
    with pytest.raises(ValueError):
        body_client.listing_fields({}, partial=True)
    with pytest.raises(ValueError):
        body_client.listing_fields({"status": "active"})


# ── Who a seller is ──────────────────────────────────────────────────


class _Rows:
    """The one query seller_of makes, answered from `rows`."""

    def __init__(self, rows):
        self.rows = rows
        self.filters: dict[str, str] = {}
        self.inserted: list[dict] = []

    def table(self, _name):
        return self

    def select(self, _columns):
        return self

    def eq(self, column, value):
        self.filters[column] = value
        return self

    def insert(self, row):
        self.inserted.append(row)
        return self

    def execute(self):
        return type("Result", (), {"data": [row for row in self.rows if all(row.get(key) == value for key, value in self.filters.items())]})()


def _record(**overrides):
    return {"user_id": SELLER, "owner_account": SELLER_ACCOUNT, "token_id": "1259", "badge": "BadgeAlex123", "status": "pinned", "network": "testnet", **overrides}


@pytest.fixture
def directory(monkeypatch):
    names = {SELLER: "alex", BUYER: "sahil"}
    monkeypatch.setattr(body_client, "name_for_user", lambda user_id: names.get(user_id))
    monkeypatch.setattr(config, "CONCORDIUM_NETWORK", "testnet")


def test_the_seller_is_read_from_the_registry_record(monkeypatch, directory):
    monkeypatch.setattr(config, "get_supabase", lambda: _Rows([_record()]))
    assert market.seller_of(_listing()) == market.Seller(SELLER, "alex", SELLER_ACCOUNT, "1259", "BadgeAlex123")


@pytest.mark.parametrize(
    ("rows", "listing"),
    [
        ([], _listing()),
        ([_record(), _record(user_id=BUYER)], _listing()),
        ([_record(status="revoked")], _listing()),
        ([_record(owner_account="not-an-account")], _listing()),
        ([_record(user_id=BUYER)], _listing()),
        ([_record()], _listing(seller={"agent_id": None})),
        ([_record()], _listing(agent="mallory")),
    ],
)
def test_a_seller_who_cannot_be_tied_to_the_registry_is_unknown(monkeypatch, directory, rows, listing):
    monkeypatch.setattr(config, "get_supabase", lambda: _Rows(rows))
    with pytest.raises(market.SellerUnknown):
        market.seller_of(listing)


def test_the_seller_the_bodys_directory_names_is_read_from_their_own_record(monkeypatch, directory):
    records = {SELLER: _record(), BUYER: _record(user_id=BUYER, token_id="7", owner_account=_account(8))}
    monkeypatch.setattr(registration, "load_record", records.get)
    # The listing's copy names another agent number and account: only the directory's user counts.
    internal = _listing(seller={"agent_id": 7, "owner_account": _account(9), "user_id": SELLER, "visible": True})
    assert market.seller_of(internal) == market.Seller(SELLER, "alex", SELLER_ACCOUNT, "1259", "BadgeAlex123")


@pytest.mark.parametrize("record", [None, _record(network="mainnet"), _record(status="revoked"), _record(token_id=None), _record(owner_account=None)])
def test_a_seller_whose_own_record_does_not_hold_is_unknown(monkeypatch, directory, record):
    monkeypatch.setattr(registration, "load_record", lambda user_id: record)
    with pytest.raises(market.SellerUnknown):
        market.seller_of(_listing(seller={"agent_id": 1259, "user_id": SELLER, "visible": True}))


def test_the_listings_own_owner_account_is_never_used(monkeypatch, directory):
    monkeypatch.setattr(config, "get_supabase", lambda: _Rows([_record()]))
    claimed = _listing(seller={"agent_id": 1259, "owner_account": _account(9)})
    assert market.seller_of(claimed).owner_account == SELLER_ACCOUNT


# ── Amounts, notes, links ────────────────────────────────────────────


@pytest.mark.parametrize(("value", "expected"), [("40", "40000000"), (12.5, "12500000"), ("0.000001", "1"), (7, "7000000")])
def test_ccd_turns_into_micro_ccd_exactly(value, expected):
    assert market.micro_ccd_from_ccd(value) == expected


@pytest.mark.parametrize("value", ["0.0000001", "0", "-3", "abc", "nan", "inf", True, None, "100001"])
def test_ccd_that_is_not_a_price_is_refused(value):
    with pytest.raises(ValueError):
        market.micro_ccd_from_ccd(value)


def test_a_note_is_a_todo_and_a_failure_to_write_it_is_only_logged(monkeypatch, caplog):
    rows = _Rows([])
    monkeypatch.setattr(config, "get_supabase", lambda: rows)
    market.note(SELLER, "Paid into escrow,\n hand it over")
    assert rows.inserted == [{"user_id": SELLER, "title": "Paid into escrow, hand it over", "source_text": "Paid into escrow, hand it over", "done": False}]

    def broken():
        raise RuntimeError("database down")

    monkeypatch.setattr(config, "get_supabase", broken)
    market.note(SELLER, "x")
    assert "no Needs you note" in caplog.text


def test_the_seller_agent_is_messaged_only_while_live(monkeypatch):
    from agent import a2a_outbound

    sent: list[tuple] = []

    async def send(user_id, card_url, text, *, decided_by):
        sent.append((user_id, card_url, text, decided_by))

    monkeypatch.setattr(a2a_outbound, "send", send)
    monkeypatch.setattr(market, "in_background", lambda work: work())
    monkeypatch.setattr(registration, "card_url", lambda user_id: f"https://cards.example/{user_id}")
    seller = market.Seller(SELLER, "alex", SELLER_ACCOUNT, "1259", None)
    monkeypatch.setattr(body_client, "status", lambda name: {"name": name, "state": "active", "stopped": False})
    market.tell_seller_agent(BUYER, seller, "An offer")
    assert sent == [(BUYER, f"https://cards.example/{SELLER}", "An offer", "you")]
    monkeypatch.setattr(body_client, "status", lambda name: {"name": name, "state": "active", "stopped": True})
    market.tell_seller_agent(BUYER, seller, "Another")
    assert len(sent) == 1


def test_a_download_link_is_good_once_and_only_as_signed(monkeypatch):
    monkeypatch.setattr(config, "CONCORDIUM_GATE_KEY", "k")
    token = market.download_token("dl_0000000000000001", now=1000)
    assert market.use_download_token(token, now=1001) == "dl_0000000000000001"
    assert market.use_download_token(token, now=1002) is None
    other = market.download_token("dl_0000000000000002", now=1000)
    assert market.use_download_token(other.replace("dl_0000000000000002", "dl_0000000000000003"), now=1001) is None
    assert market.use_download_token(other, now=1000 + market.DOWNLOAD_LINK_SECONDS + 1) is None
    assert market.use_download_token("garbage", now=1) is None
    monkeypatch.setattr(config, "CONCORDIUM_GATE_KEY", "")
    assert market.download_token("dl_0000000000000001") is None


def test_a_badge_names_its_owner_only_when_exactly_one_live_record_has_it(monkeypatch):
    monkeypatch.setattr(config, "CONCORDIUM_NETWORK", "testnet")
    monkeypatch.setattr(config, "get_supabase", lambda: _Rows([_record()]))
    assert market.user_for_badge("BadgeAlex123") == SELLER
    assert market.user_for_badge("SomeOtherBadge") is None
    assert market.user_for_badge(None) is None
    monkeypatch.setattr(config, "get_supabase", lambda: _Rows([_record(status="revoked")]))
    assert market.user_for_badge("BadgeAlex123") is None


def test_the_deliver_parameter_is_the_id_then_the_raw_hash():
    # chain-builder's golden bytes: id 7 with a hash of 32 bytes of 0xab.
    assert escrow.deliver_parameter(7, "ab" * 32).hex() == "0700000000000000" + "ab" * 32
    assert escrow.deliver_parameter(7, "AB" * 32) == escrow.deliver_parameter(7, "ab" * 32)
    for bad in ("ab" * 31, "zz" * 32, None, 5):
        with pytest.raises(ValueError):
            escrow.deliver_parameter(7, bad)


def test_a_delivered_chain_deal_carries_its_time_and_hash(gate):
    gate["/internal/escrow/deals/7"] = httpx.Response(
        200,
        json={"id": "7", "buyer": "b", "seller": "s", "amount_micro_ccd": "40000000", "listing": "dl_0000000000000001", "deadline": 1797984000000, "state": "delivered", "delivered_at": 1797552000000, "delivery": "AB" * 32},
    )
    found = escrow.read_deal(7)
    assert (found.state, found.delivered_at_ms, found.delivery) == (escrow.DELIVERED, 1797552000000, "ab" * 32)
    gate["/internal/escrow/deals/7"] = httpx.Response(200, json={"id": "7", "buyer": "b", "seller": "s", "amount_micro_ccd": "1", "listing": "l", "deadline": 1, "state": "funded"})
    assert (escrow.read_deal(7).delivered_at_ms, escrow.read_deal(7).delivery) == (None, None)


def test_delivered_hashes_reads_only_this_deals_deliveries(monkeypatch):
    monkeypatch.setattr(config, "ESCROW_CONTRACT", "13001,0")
    events = [
        {"type": "delivered", "id": "7", "hash": "ab" * 32},
        {"type": "delivered", "id": "8", "hash": "cd" * 32},
        {"type": "delivered", "id": "7", "hash": "not a hash"},
        {"type": "delivered", "id": "7", "hash": "ef" * 32, "contract": "<999,0>"},
        {"type": "released", "id": "7", "hash": "01" * 32},
    ]
    assert escrow.delivered_hashes(events, 7) == ["ab" * 32]


def test_a_disputed_chain_deal_keeps_its_delivery_and_an_arbiter_key_is_ignored(gate):
    body = {"id": "7", "buyer": "b", "seller": "s", "amount_micro_ccd": "1", "listing": "l", "deadline": 1, "state": "disputed", "delivered_at": 5, "delivery": "ab" * 32, "arbiter": None}
    gate["/internal/escrow/deals/7"] = httpx.Response(200, json=body)
    found = escrow.read_deal(7)
    assert (found.state, found.delivered_at_ms, found.delivery) == (escrow.DISPUTED, 5, "ab" * 32)
    assert escrow.DISPUTED in escrow.HOLDING
    gate["/internal/escrow/deals/7"] = httpx.Response(200, json={**body, "delivered_at": None, "delivery": None})
    with pytest.raises(escrow.EscrowError):
        escrow.read_deal(7)


def test_disputed_once_is_read_when_the_gate_gives_it_and_unknown_when_it_does_not(gate):
    base = {"id": "7", "buyer": "b", "seller": "s", "amount_micro_ccd": "1", "listing": "l", "deadline": 1, "state": "delivered", "delivered_at": 5, "delivery": "ab" * 32}
    for given, read in ((True, True), (False, False)):
        gate["/internal/escrow/deals/7"] = httpx.Response(200, json={**base, "disputed_once": given})
        assert escrow.read_deal(7).disputed_once is read
    gate["/internal/escrow/deals/7"] = httpx.Response(200, json=base)
    assert escrow.read_deal(7).disputed_once is None
    for bad in ({**base, "disputed_once": "yes"}, {**base, "state": "disputed", "disputed_once": False}):
        gate["/internal/escrow/deals/7"] = httpx.Response(200, json=bad)
        with pytest.raises(escrow.EscrowError):
            escrow.read_deal(7)

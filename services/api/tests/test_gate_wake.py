"""Opening the app wakes the hosted gateway in the background, at most once every ten minutes."""

from __future__ import annotations

import threading

import pytest

import config
from agent.concordium import gate


class _Clock:
    def __init__(self) -> None:
        self.now = 1_000.0

    def monotonic(self) -> float:
        return self.now


@pytest.fixture
def nudges(monkeypatch):
    seen: list[str] = []
    done = threading.Event()

    def fake_get(url, timeout):
        seen.append(url)
        done.set()

    clock = _Clock()
    monkeypatch.setattr(config, "CONCORDIUM_GATEWAY_URL", "https://gate.example/")
    monkeypatch.setattr(config, "CONCORDIUM_GATE_KEY", "key")
    monkeypatch.setattr(gate.httpx, "get", fake_get)
    monkeypatch.setattr(gate.time, "monotonic", clock.monotonic)
    monkeypatch.setattr(gate, "_last_wake", 0.0)
    return seen, done, clock


def test_the_first_visit_wakes_the_gateway_and_a_second_one_soon_after_does_not(nudges):
    seen, done, clock = nudges
    # when the app is opened
    gate.wake()
    assert done.wait(2)
    # then the gateway's health route was asked
    assert seen == ["https://gate.example/health"]
    # and when the app is opened again five minutes later, nothing more is sent
    clock.now += 300
    gate.wake()
    assert seen == ["https://gate.example/health"]


def test_ten_minutes_later_it_is_woken_again(nudges):
    seen, done, clock = nudges
    gate.wake()
    assert done.wait(2)
    done.clear()
    # when the app is opened after the ten minutes are up
    clock.now += 601
    gate.wake()
    # then the gateway is nudged again
    assert done.wait(2)
    assert len(seen) == 2


def test_without_a_gateway_nothing_is_sent(nudges, monkeypatch):
    seen, _, _ = nudges
    monkeypatch.setattr(config, "CONCORDIUM_GATE_KEY", "")
    gate.wake()
    assert seen == []

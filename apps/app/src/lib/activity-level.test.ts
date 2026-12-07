import assert from "node:assert/strict";
import { test } from "node:test";

import { createActivityMeter, HALF_LIFE_MS, POINTER_CEILING } from "./activity-level";

test("nothing has happened yet, so the level is zero", () => {
  assert.equal(createActivityMeter().read(5_000), 0);
});

test("one key lifts the level, and it falls to half after one half-life", () => {
  const meter = createActivityMeter();
  meter.typed(1_000);
  const lifted = meter.read(1_000);
  assert.ok(lifted > 0 && lifted < 1);
  assert.ok(Math.abs(meter.read(1_000 + HALF_LIFE_MS) - lifted / 2) < 1e-9);
});

test("steady typing climbs towards full and never passes it", () => {
  const meter = createActivityMeter();
  let previous = 0;
  for (let key = 0; key < 60; key++) {
    const at = key * 100;
    meter.typed(at);
    const now = meter.read(at);
    assert.ok(now >= previous && now <= 1);
    previous = now;
  }
  assert.equal(previous, 1);
});

test("the pointer alone cannot lift the level past its ceiling", () => {
  const meter = createActivityMeter();
  for (let step = 0; step < 400; step++) meter.moved(90, step * 8);
  assert.equal(meter.read(399 * 8), POINTER_CEILING);
});

test("moving the pointer does not lower a level that typing has set higher", () => {
  const meter = createActivityMeter();
  for (let key = 0; key < 40; key++) meter.typed(key * 50);
  const typed = meter.read(2_000);
  assert.ok(typed > POINTER_CEILING);
  meter.moved(60, 2_000);
  assert.equal(meter.read(2_000), typed);
});

test("a jump across the window counts as one short step", () => {
  const jumped = createActivityMeter();
  const stepped = createActivityMeter();
  jumped.moved(4_000, 0);
  stepped.moved(120, 0);
  assert.equal(jumped.read(0), stepped.read(0));
  assert.ok(jumped.read(0) < POINTER_CEILING);
});

test("a time before the last event does not make the level grow", () => {
  const meter = createActivityMeter();
  meter.typed(1_000);
  assert.equal(meter.read(400), meter.read(1_000));
});

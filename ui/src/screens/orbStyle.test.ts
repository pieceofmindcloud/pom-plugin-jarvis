import { test } from "node:test";
import assert from "node:assert/strict";
import { BOLT_SEGMENTS, BoltField, boltRate, MAX_BOLTS, PHASE_SPIN, spinRate, TALKING_SPIN, talking } from "./orbStyle";

test("the orb turns twenty times faster while the person talks", () => {
  assert.equal(spinRate("listening", 0), PHASE_SPIN.listening);
  assert.equal(spinRate("listening", 1), PHASE_SPIN.listening * TALKING_SPIN);
  assert.equal(TALKING_SPIN, 20);
  // its own voice while it speaks is not the person talking
  assert.equal(spinRate("speaking", 1), PHASE_SPIN.speaking);
  assert.equal(talking("idle", 1), 0);
});

test("rays leave the orb only while the person talks", () => {
  assert.equal(boltRate("listening", 0), 0);
  assert.equal(boltRate("speaking", 1), 0);
  assert.ok(boltRate("listening", 1) > boltRate("listening", 0.1));

  const field = new BoltField(1.7);
  field.step(0.05, 0);
  assert.equal(field.bolts.length, 0);
  for (let i = 0; i < 20; i++) field.step(0.05, 200);
  assert.equal(field.bolts.length <= MAX_BOLTS, true);
  assert.ok(field.bolts.length > 0);
  for (const bolt of field.bolts) {
    assert.equal(bolt.points.length, BOLT_SEGMENTS * 2);
    const [x, y] = [bolt.points[0], bolt.points[1]];
    assert.ok(Math.abs(Math.hypot(x, y) - 1.02) < 1e-6, "a ray starts on the sphere's rim");
  }
  for (const [, , , , light] of field.segments()) assert.ok(light >= 0 && light <= 1);

  // they fade out once the person stops
  for (let i = 0; i < 20; i++) field.step(0.05, 0);
  assert.equal(field.bolts.length, 0);
  assert.deepEqual(field.segments(), []);
});

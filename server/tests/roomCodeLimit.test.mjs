import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRoomCodeLimit } from '../roomCodeLimit.js';

function fixture() {
  let now = 0;
  const limit = createRoomCodeLimit(() => now);
  function attempt(employeeId, response = 404, ip = '127.0.0.1') {
    const res = Object.assign(new EventEmitter(), {
      statusCode: response, writableFinished: true,
      status(n) { this.statusCode = n; return this; },
      set() { return this; },
      json(body) { this.body = body; },
    });
    limit({ auth: { user: { employeeId } }, ip }, res, () => {
      if (response) res.emit('close');
    });
    return res;
  }
  return { attempt, advance(ms) { now += ms; } };
}

test('BRD-080: cooldown follows the account, expires and never extends on rejection', () => {
  const { attempt, advance } = fixture();
  for (let n = 0; n < 5; n++) assert.equal(attempt('A').statusCode, 404);
  assert.equal(attempt('A', 200, '127.0.0.2').body.retryAfterSeconds, 60);
  assert.equal(attempt('B', 200).statusCode, 200);
  advance(59_999);
  assert.equal(attempt('A').body.retryAfterSeconds, 1);
  advance(1);
  assert.equal(attempt('A', 200).statusCode, 200);
});

test('RRP-019: old misses, validation errors and server errors do not consume the budget', () => {
  const { attempt, advance } = fixture();
  for (let n = 0; n < 4; n++) attempt('A');
  advance(50_000);
  attempt('A', 400);
  attempt('A', 503);
  advance(10_001);
  for (let n = 0; n < 5; n++) assert.equal(attempt('A').statusCode, 404);
  assert.equal(attempt('A').statusCode, 429);
});

test('guest concurrent lookups reserve slots per IP and release successful responses', () => {
  const { attempt } = fixture();
  const pending = Array.from({length: 5}, () => attempt(undefined, null));
  assert.equal(attempt().statusCode, 429);
  assert.equal(attempt(undefined, 200, '127.0.0.2').statusCode, 200);
  for (const response of pending) {
    response.status(200).emit('close');
  }
  assert.equal(attempt(undefined, 200).statusCode, 200);
});

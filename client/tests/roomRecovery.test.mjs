import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { ConnectionState, DisconnectReason, RoomEvent } from 'livekit-client';
import React from 'react';
import { act, create } from 'react-test-renderer';
import { useRoomRecovery } from '../src/useRoomRecovery.ts';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
async function fixture(t, session = { status: 'active', canReconnect: true }) {
  const original = { window: globalThis.window, fetch: globalThis.fetch };
  const navigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { onLine: false } });
  globalThis.window = Object.assign(new EventTarget(), { setTimeout, clearTimeout });
  const calls = [];
  globalThis.fetch = async (url, options) => {
    assert.equal(url, '/api/meetings/abc/transcript');
    assert.equal(options.headers.get('Authorization'), 'Bearer main');
    return Response.json(session);
  };
  const room = Object.assign(new EventEmitter(), {
    state: ConnectionState.Disconnected,
    async connect(url, token) {
      calls.push([url, token]);
      this.state = ConnectionState.Connected;
      this.emit(RoomEvent.Connected);
    },
  });
  let state, root;
  function Harness() {
    state = useRoomRecovery(room, 'abc', 'main', 'wss://example.test', 'group');
    return null;
  }
  await act(async () => { root = create(React.createElement(Harness)); });
  t.after(() => {
    act(() => root.unmount());
    Object.assign(globalThis, original);
    Object.defineProperty(globalThis, 'navigator', navigator);
  });
  return {
    calls, room, state: () => state,
    drop: reason => act(() => { room.emit(RoomEvent.Disconnected, reason); }),
    online: () => act(async () => {
      globalThis.navigator.onLine = true;
      window.dispatchEvent(new Event('online'));
      window.dispatchEvent(new Event('online'));
    }),
  };
}

test('RRP-047: offline waits and repeated online events restore the same room once', async t => {
  const f = await fixture(t);
  f.drop(DisconnectReason.SIGNAL_CLOSE);
  assert.match(f.state().message, /Internet terputus/);
  assert.equal(f.calls.length, 0);
  await f.online();
  assert.deepEqual(f.calls, [['wss://example.test', 'group']]);
  assert.equal(f.state().message, '');
});

test('RRP-047: a terminal disconnect cancels pending recovery', async t => {
  const f = await fixture(t);
  for (const reason of [DisconnectReason.CLIENT_INITIATED, DisconnectReason.PARTICIPANT_REMOVED,
    DisconnectReason.ROOM_DELETED, DisconnectReason.DUPLICATE_IDENTITY]) {
    f.drop(DisconnectReason.SIGNAL_CLOSE);
    f.drop(reason);
    await f.online();
    assert.equal(f.state().retry, undefined);
  }
  assert.equal(f.calls.length, 0);
});

test('RRP-047: server closure prevents rejoining even after connectivity returns', async t => {
  const f = await fixture(t, { status: 'ended', canReconnect: false });
  f.drop(DisconnectReason.CONNECTION_TIMEOUT);
  await f.online();
  assert.equal(f.calls.length, 0);
  assert.match(f.state().message, /tidak lagi tersedia/);
});

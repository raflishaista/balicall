import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const source = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
const tree = ts.createSourceFile('App.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
function find(node, match) {
  return match(node) ? node : ts.forEachChild(node, child => find(child, match));
}

test('RRP-081: restoring a call keeps device selection but never enables capture', () => {
  const declaration = find(tree, n => ts.isVariableDeclaration(n) && n.name.getText(tree) === '[joinMedia, setJoinMedia]');
  const init = declaration.initializer.arguments[0].getText(tree);
  const read = new Function('shouldRestoreCall', 'preJoinMedia', 'return (' + init + ')()');
  const choices = Object.freeze({ microphoneEnabled: true, cameraEnabled: true, microphoneId: 'chosen' });
  assert.deepEqual(read(true, { choices }), { ...choices, cameraEnabled: false, microphoneEnabled: false });
  assert.deepEqual(read(false, { choices }), choices);
});

test('RRP-020: browser history isolates fresh rooms, invitations and guest codes', () => {
  const block = find(tree, n => ts.isIfStatement(n) && n.expression.getText(tree) === "nextRoute.view === 'lobby'");
  const restore = new Function('nextRoute','isGuest','authUser',`
    let code = 'OLD00', name = 'previous', otherLobbyDraft = {current: { code }};
    const setRoomCode = v => code = v, setRoomName = v => name = v;
    const generateRoomCode = () => 'NEW01', setMeetingIntent = () => {}, setLobbyInviteCode = () => {}, setJoinError = () => {};
    ${block.thenStatement.getText(tree)}
    return [code, name, otherLobbyDraft.current];
  `);
  assert.deepEqual(restore({intent:'join'}, false, {}), ['', '', null]);
  assert.deepEqual(restore({intent:'create',roomCode:'OLD00'}, false, {}), ['NEW01', '', null]);
  assert.deepEqual(restore({intent:'join',roomCode:'AB123'}, false, {}), ['AB123', '', null]);
  assert.deepEqual(restore({}, true, {guestRoomCode:'GT123', guestRoomName:'Guest'}), ['GT123','Guest',null]);
});

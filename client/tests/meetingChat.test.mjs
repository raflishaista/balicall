import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

function load(file) {
  const source = readFileSync(new URL('../src/' + file, import.meta.url), 'utf8');
  const exports = {};
  new Function('exports', ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText)(exports);
  return exports;
}
const { meetingName, chatLength, CHAT_LIMIT } = load('meetingChat.ts');

test('RRP-084: same-name guests have consistent labels across views without raw identifiers', () => {
  const a = meetingName('GUEST-abcd-01', 'Ari (Tamu)');
  const b = meetingName('GUEST-abcd-02', 'Ari (Tamu)');
  assert.notEqual(a,b);
  assert.equal(a,meetingName('GUEST-abcd-01','Ari'));
  assert.doesNotMatch(a,/GUEST-|abcd/i);
  assert.equal(meetingName('EMP-001','Ari'),'Ari');
  assert.doesNotMatch(meetingName('GUEST-abcd-01'),/GUEST-/);
});

test('RRP-039: count code points and reject a 2000-character draft without truncating it', () => {
  assert.equal(chatLength('😃'.repeat(1000)),CHAT_LIMIT);
  assert.ok(chatLength('a'.repeat(2000)) > CHAT_LIMIT);
});

test('RRP-039 and RRP-092: retry preserves request ID, line breaks and emoji until confirmation', async () => {
  const { createSaveQueue } = load('saveQueue.ts');
  const ids = [];
  const message = 'Satu 😃\nDua https://example.test';
  let draft = message;
  const queue = createSaveQueue({ onSaved: () => {draft = '';}, onChange: () => {}, retryDelayMs:0 });
  queue.enqueue(async id => {
    ids.push(id);
    if (ids.length === 1) throw Object.assign(new Error('offline'),{retryable:false});
    return draft;
  },'chat-01');
  await assert.rejects(queue.flush());
  assert.equal(draft,message);
  await queue.flush();
  assert.equal(draft,'');
  assert.deepEqual(ids,['chat-01','chat-01']);
});

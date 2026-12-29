import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';

const source = file => readFileSync(new URL('../src/' + file + '.tsx', import.meta.url), 'utf8');
const controls = {};
new Function('exports','require', ts.transpileModule(source('MeetingControls'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
}).outputText)(controls, createRequire(import.meta.url));

test('RRP-095 and RRP-070: separate end and recording controls, always allow personal leave', () => {
  for (const [canEndMeeting,canRecord] of [[true,true],[false,true],[false,false],[undefined,undefined]]) {
    const html = renderToStaticMarkup(createElement(controls.MeetingControls, {canRecord,canEndMeeting,connected:true}));
    assert.equal(html.includes('class="leave-button"'), Boolean(canEndMeeting));
    assert.equal(html.includes('aria-label="Mulai rekaman"'), Boolean(canRecord));
    assert.ok(html.includes('class="leave-simple"'));
  }
});

test('RRP-094: sync silent calls and ignore missing or stale recording snapshots', () => {
  const tree = ts.createSourceFile('App.tsx',source('App'),ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
  function find(node) {
    if (ts.isIfStatement(node) && node.expression.getText(tree).includes('revision === recordingRevision.current')) return node;
    return ts.forEachChild(node,find);
  }
  const sync = new Function('data','revision','recordingRevision','setIsRecording',find(tree).getText(tree));
  const states = [];
  const revision = {current:0};
  const update = (recording, id=0) => sync({recording},id,revision,v=>states.push(v));
  update({status:'active'});
  update(undefined);
  update({status:'stopped'});
  update(null);
  revision.current++;
  update({status:'active'});
  assert.deepEqual(states,[true,false,false]);
});
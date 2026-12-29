import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const source = readFileSync(new URL('../src/Workspace.tsx', import.meta.url), 'utf8');
const require = createRequire(import.meta.url);
const out = {};
new Function('exports','require',ts.transpileModule(source, {
  compilerOptions: {module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX,target:ts.ScriptTarget.ES2022}
}).outputText.replaceAll('import.meta.env','({})'))(out, name => name.startsWith('.') ? {} : require(name));

function options(profile,current,required) {
  const html = renderToStaticMarkup(h(out.MeetingDepartmentOptions,{profile,current,required}));
  return { html, names: Array.from(html.matchAll(/<option[^>]*>([^<]+)<\/option>/g), match => match[1]) };
}

test('RRP-011: both forms offer the full list once, with different empty selection rules',()=>{
  const lobby = options('IT Operations','General',false);
  const schedule = options('IT Operations','Radio Frequency',true);
  assert.deepEqual(lobby.names,schedule.names);
  assert.deepEqual(lobby.names,['Pilih departemen','General','NOC &amp; Core Network','Field Transmission',
    'Fiber Infrastructure','Project Management','IT Operations','Tower Maintenance','Radio Frequency']);
  assert.doesNotMatch(lobby.html,/disabled/);
  assert.match(schedule.html,/value="" disabled/);
});

test('RRP-011: preserve custom account departments without duplicates or blank options',()=>{
  assert.deepEqual(options('QA','QA',false).names,options('QA','General',true).names);
  assert.equal(options('QA','QA',false).names.filter(name=>name==='QA').length,1);
  assert.equal(options(undefined,'',true).names.length,9);
});

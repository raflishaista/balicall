import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createElement as h } from 'react';
import { act, create } from 'react-test-renderer';
import ts from 'typescript';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const require = createRequire(import.meta.url);
function load(file) {
  const code = readFileSync(new URL('../src/' + file + '.tsx',import.meta.url),'utf8');
  const out = {};
  new Function('exports','require',ts.transpileModule(code,{
    compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX,target:ts.ScriptTarget.ES2022}
  }).outputText.replaceAll('import.meta.env','({})'))(out, name => name.startsWith('.') ? {} : require(name));
  return out;
}

test('BRD-062 and BRD-039: open the same meeting before and after filtering',async t=>{
  const {HomeDashboard} = load('Workspace');
  const lastMeeting = {meetingId:'old',title:'Rapat Bulanan',roomName:'Sentra',endedAt:new Date().toISOString(),transcriptCount:1};
  const recentMeetings = [{...lastMeeting,meetingId:'new',title:'Review',roomName:'Tim'},lastMeeting];
  const calls=[];
  let view;
  await act(async()=>{view=create(h(HomeDashboard,{recentMeetings,employeeName:'QC',onOpenRecent:id=>calls.push(id),onViewAll:()=>calls.push('all')}));});
  t.after(()=>act(async()=>view.unmount()));
  const cards=()=>view.root.findAllByProps({className:'recent-meeting'});
  for (const value of ['', 'buLANan', 'SENTRA', 'unknown']) {
    await act(async()=>view.root.findByProps({'aria-label':'Cari rapat terakhir'}).props.onChange({target:{value}}));
    if(value==='unknown')assert.equal(cards().length,0);
    else {
      assert.equal(cards()[0].type,'button');
      cards()[0].props.onClick();
    }
  }
  view.root.findByProps({className:'text-action recent-history'}).props.onClick();
  assert.deepEqual(calls,['new','old','old','all']);
});

test('RRP-044: Escape respects overlays, composition and fullscreen, and removes its listener',async t=>{
  const {MeetingPanel}=load('MeetingPanel');
  const previous=globalThis.document;
  const previousElement=globalThis.HTMLElement;
  globalThis.HTMLElement=class {};
  const doc=globalThis.document=new EventTarget();
  let overlay=true, closes=0, view;
  doc.querySelector=()=>overlay;
  t.after(async()=>{await act(async()=>view?.unmount());globalThis.document=previous;globalThis.HTMLElement=previousElement;});
  const render=open=>h(MeetingPanel,{open,compact:false,onClose:()=>closes++});
  const escape=async(props={})=>act(async()=>{doc.dispatchEvent(Object.assign(new Event('keydown',{cancelable:true}),{key:'Escape',...props}));});
  await act(async()=>{view=create(render(true));});
  await escape();overlay=false;
  await escape({repeat:true});await escape({isComposing:true});
  doc.fullscreenElement={};await escape();doc.fullscreenElement=null;
  assert.equal(closes,0);
  await escape();assert.equal(closes,1);
  await act(async()=>view.update(render(false)));await escape();assert.equal(closes,1);
});

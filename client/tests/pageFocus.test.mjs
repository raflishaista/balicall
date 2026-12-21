import {test} from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import {act,create} from 'react-test-renderer';
import {usePageFocus} from '../src/usePageFocus.ts';
globalThis.IS_REACT_ACT_ENVIRONMENT=true;
test('page navigation focuses main once without stealing focus on unrelated updates or from an open dialog',async t=>{
 const original=globalThis.document,originalWindow=globalThis.window;let modal=false,count=0,preventScrollValues=[],scrollCalls=0,root;
 globalThis.document={querySelector:()=>modal?{}:null};
 globalThis.window={scrollTo(x,y){if(x===0&&y===0)scrollCalls++;}};
 const target={current:{focus(options){count++;preventScrollValues.push(Boolean(options?.preventScroll));}}};
 function Harness({page}){usePageFocus(page,target);return null;}
 const render=async page=>act(async()=>{const element=React.createElement(Harness,{page});if(root)root.update(element);else root=create(element);});
 t.after(async()=>{await act(async()=>root?.unmount());globalThis.document=original;globalThis.window=originalWindow;});
 await render('home');assert.equal(count,1);assert.equal(scrollCalls,1);assert.deepEqual(preventScrollValues,[true]);
 await render('home');assert.equal(count,1,'clock/profile updates must not steal focus');
 await render('lobby:create');assert.equal(count,2);
 await render('lobby:join');assert.equal(count,3,'changing lobby intent is navigation');
 modal=true;await render('settings');assert.equal(count,3,'open dialog owns focus');
 modal=false;await render('in-call');assert.equal(count,4);
 target.current=null;await render('summary');assert.equal(count,4,'missing target is safe');
 assert.ok(preventScrollValues.every(Boolean),'focus must pass preventScroll:true so sticky header never occludes top buttons');
});

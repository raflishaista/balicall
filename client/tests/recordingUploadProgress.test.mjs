import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import React from 'react';
import * as jsx from 'react/jsx-runtime';
import { act, create } from 'react-test-renderer';
import ts from 'typescript';
import { apiUpload, AUTH_EXPIRED_EVENT, featureError, setAuthCsrfToken } from '../src/api.ts';

class UploadRequest extends EventTarget {
  upload = new EventTarget();
  headers = new Headers();

  open(method, url) { Object.assign(this, { method, url }); }
  setRequestHeader(name, value) { this.headers.set(name, value); }
  getResponseHeader(name) { return this.responseHeaders?.get(name) ?? null; }
  send(body) { this.body = body; }

  progress(loaded, total, lengthComputable = true) {
    this.upload.dispatchEvent(Object.assign(new Event('progress'), { loaded, total, lengthComputable }));
  }

  finish(status, response, headers) {
    Object.assign(this, { status, response, responseHeaders: new Headers(headers) });
    this.dispatchEvent(new Event('load'));
  }
}

function mockRequest(t) {
  const request = new UploadRequest();
  const original = globalThis.XMLHttpRequest;
  globalThis.XMLHttpRequest = function () { return request; };
  t.after(() => {
    globalThis.XMLHttpRequest = original;
    setAuthCsrfToken(null);
  });
  return request;
}

test('upload reports transport progress and waits for server acknowledgement', async t => {
  const request = mockRequest(t);
  const form = new FormData();
  const updates = [];
  form.append('file', new Blob(['qc']), 'qc.mp3');
  setAuthCsrfToken('qc-csrf-token');
  let completed = false;
  const pending = apiUpload('/recording-uploads', form, 45000, value => updates.push(value))
    .then(value => { completed = true; return value; });

  assert.equal(request.url, '/api/recording-uploads');
  assert.equal(request.method, 'POST');
  assert.equal(request.withCredentials, true);
  assert.equal(request.timeout, 45000);
  assert.equal(request.headers.get('X-CSRF-Token'), 'qc-csrf-token');
  assert.equal(request.headers.has('Content-Type'), false);
  assert.equal(request.body, form);
  request.progress(10, 0, false);
  request.progress(42, 100);
  request.upload.dispatchEvent(new Event('load'));
  await Promise.resolve();
  assert.equal(completed, false);
  assert.deepEqual(updates, [{ phase: 'sending', fraction: null }, { phase: 'sending', fraction: 0.42 }, { phase: 'confirming' }]);
  request.finish(202, { success: true });
  assert.deepEqual(await pending, { success: true });
});

test('upload preserves session expiry, request references and network failures', async t => {
  const request = mockRequest(t);
  const originalWindow = globalThis.window;
  globalThis.window = new EventTarget();
  t.after(() => { globalThis.window = originalWindow; });
  setAuthCsrfToken('qc-csrf-token');
  let expired = false;
  globalThis.window.addEventListener(AUTH_EXPIRED_EVENT, () => { expired = true; });

  const pending = apiUpload('/recording-uploads', new FormData(), 1000, () => {});
  const requestId = '12345678-1111-4222-8333-123456789abc';
  request.finish(401, { error: 'Sesi berakhir', code: 'AUTH_REQUIRED' }, { 'X-Request-ID': requestId });
  await assert.rejects(pending, { message: 'Sesi berakhir', status: 401, code: 'AUTH_REQUIRED', requestId });
  assert.equal(expired, true);

  const timeout = apiUpload('/recording-uploads', new FormData(), 1000, () => {});
  request.dispatchEvent(new Event('timeout'));
  await assert.rejects(timeout, { status: 0, retryable: true });
});

test('recording form distinguishes transfer, server acknowledgement and queued recording', async t => {
  const request = mockRequest(t);
  const previousEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  let root;
  t.after(async () => {
    if (root) await act(async () => root.unmount());
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousEnvironment;
  });

  const modules = {
    react: React,
    'react/jsx-runtime': jsx,
    'lucide-react': new Proxy({}, { get: () => () => null }),
    './api': {
      apiUpload, featureError,
      apiRequest: async path => path.endsWith('/options') ? {
        stt: { default: 'small', models: ['small'] },
        llm: { default: 'demo', models: ['demo'] },
        diarizer: { default: 'none', byModel: { small: ['none'] } },
      } : { uploads: [] },
    },
    './SyncedAudioPlayer': {},
    './SummaryHistory.css': {},
    './RecordingUpload.css': {},
  };
  for (const [file, key] of [
    ['recordingUploads.ts', './recordingUploads'],
    ['RecordingUploadView.tsx', './RecordingUploadView'],
  ]) {
    const source = readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8');
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
    });
    const exports = {};
    new Function('exports', 'require', outputText)(exports, name => modules[name]);
    modules[key] = exports;
  }
  await act(async () => {
    root = create(React.createElement(modules['./RecordingUploadView'].RecordingUploadView, { onBack() {} }));
  });
  const file = new File(['qc'], 'Rapat T9.mp3', { type: 'audio/mpeg' });
  await act(async () => {
    root.root.findByProps({ type: 'file' }).props.onChange({ currentTarget: { files: [file] } });
  });
  await act(async () => {
    root.root.findByProps({ className: 'button-primary' }).props.onClick();
  });
  await act(async () => request.progress(42, 100));
  assert.equal(root.root.findByProps({ role: 'progressbar' }).props['aria-valuenow'], 42);
  await act(async () => request.upload.dispatchEvent(new Event('load')));
  assert.match(JSON.stringify(root.toJSON()), /Menunggu konfirmasi server/);
  assert.equal(root.root.findAllByProps({ 'aria-current': 'step' }).length, 0);
  await act(async () => request.finish(202, { upload: {
    id: 'qc', title: 'Rapat T9', originalFilename: file.name,
    fileSize: file.size, durationSeconds: null, status: 'queued', stage: null,
    createdAt: '2026-11-30T05:00:00Z',
  } }));
  assert.equal(root.root.findAllByProps({ role: 'progressbar' }).length, 0);
  assert.match(JSON.stringify(root.toJSON()), /File diterima/);
  const statuses = root.root.findAllByProps({ role: 'status' });
  assert.ok(statuses.some(el => el.props.children === 'Dalam antrean'));
  const completedStep = root.root.findByProps({ className: 'is-complete' });
  assert.ok(completedStep.findAllByType('span').some(span => span.props.children === 'Unggah & validasi'));
});

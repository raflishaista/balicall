import { test } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { act, create } from 'react-test-renderer';
import { useTrackUnavailable } from '../src/useTrackUnavailable.ts';
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
class Native extends EventTarget { readyState = 'live'; muted = false; }
test('track lifecycle switches fallback on mute/ended, recovers on unmute and rebinds replacement', async () => {
  let unavailable, root;
  const track = new Native(), next = new Native();
  function Harness({ track }) {
    const value = useTrackUnavailable(track);
    React.useEffect(() => { unavailable = value; }, [value]);
    return null;
  }
  await act(async () => { root = create(React.createElement(Harness, { track })); });
  try {
    assert.equal(unavailable, false);
    await act(async () => { track.muted = true; track.dispatchEvent(new Event('mute')); }); assert.equal(unavailable, true);
    await act(async () => { track.muted = false; track.dispatchEvent(new Event('unmute')); }); assert.equal(unavailable, false);
    await act(async () => { track.readyState = 'ended'; track.dispatchEvent(new Event('ended')); }); assert.equal(unavailable, true);
    await act(async () => { root.update(React.createElement(Harness, { track: next })); }); assert.equal(unavailable, false);
    await act(async () => { track.dispatchEvent(new Event('ended')); }); assert.equal(unavailable, false);
    await act(async () => { root.update(React.createElement(Harness)); }); assert.equal(unavailable, true);
  } finally { await act(async () => root.unmount()); }
});

test('ParticipantVideoTile keeps VideoTrack mounted while track is temporarily muted so LiveKit adaptiveStream stays subscribed', async () => {
  const { readFileSync } = await import('node:fs');
  const { createRequire } = await import('node:module');
  const ts = (await import('typescript')).default;
  const require = createRequire(import.meta.url);

  let cameraMuted = false;
  function VideoTrackStub(props) {
    return React.createElement('video', { 'data-testid': 'lk-video', style: props.style });
  }
  function ParticipantTileStub(props) {
    return React.createElement('div', { className: props.className }, props.children);
  }

  const dependencies = {
    react: React,
    'react/jsx-runtime': require('react/jsx-runtime'),
    './useTrackUnavailable': { useTrackUnavailable },
    './meetingChat': { meetingName: (id, name) => name || id },
    './presentation': { initials: name => (name || '?').slice(0, 2).toUpperCase() },
    'livekit-client': { Track: { Source: { Microphone: 'microphone', Camera: 'camera' } } },
    'lucide-react': {
      AudioLines: () => null,
      Hand: () => null,
      Mic: () => null,
      MicOff: () => null,
      VideoOff: () => null,
    },
    '@livekit/components-react': {
      isTrackReference: ref => Boolean(ref && ref.publication),
      ParticipantTile: ParticipantTileStub,
      VideoTrack: VideoTrackStub,
      useIsMuted: ref => (ref?.source === 'microphone' ? false : cameraMuted),
      useIsSpeaking: () => false,
    },
  };

  const source = readFileSync(new URL('../src/ParticipantVideoTile.tsx', import.meta.url), 'utf8');
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const exports = {};
  new Function('exports', 'require', code)(exports, name => dependencies[name] || {});

  const mediaTrack = new Native();
  const makeRef = () => ({
    participant: { identity: 'emp-1', name: 'Budi', isLocal: false },
    source: 'camera',
    publication: { track: { mediaStreamTrack: mediaTrack } },
  });

  let root;
  await act(async () => {
    root = create(React.createElement(exports.ParticipantVideoTile, { trackRef: makeRef() }));
  });
  try {
    // 1. Live and unmuted -> VideoTrack mounted and visible
    let videos = root.root.findAllByProps({ 'data-testid': 'lk-video' });
    assert.equal(videos.length, 1);
    assert.equal(videos[0].props.style.opacity, undefined);

    // 2. Temporary WebRTC RTP mute -> placeholder shown, AND VideoTrack remains mounted (opacity: 0)
    await act(async () => {
      mediaTrack.muted = true;
      mediaTrack.dispatchEvent(new Event('mute'));
    });
    videos = root.root.findAllByProps({ 'data-testid': 'lk-video' });
    assert.equal(videos.length, 1, 'VideoTrack must stay mounted during transient RTP mute');
    assert.equal(videos[0].props.style.opacity, 0);
    assert.match(JSON.stringify(root.toJSON()), /Video tidak tersedia/);

    // 3. RTP resumes -> VideoTrack becomes visible again
    await act(async () => {
      mediaTrack.muted = false;
      mediaTrack.dispatchEvent(new Event('unmute'));
    });
    videos = root.root.findAllByProps({ 'data-testid': 'lk-video' });
    assert.equal(videos.length, 1);
    assert.equal(videos[0].props.style.opacity, undefined);

    // 4. Explicit camera mute -> VideoTrack unmounts cleanly
    cameraMuted = true;
    await act(async () => {
      root.update(React.createElement(exports.ParticipantVideoTile, { trackRef: makeRef() }));
    });
    videos = root.root.findAllByProps({ 'data-testid': 'lk-video' });
    assert.equal(videos.length, 0);
  } finally {
    await act(async () => root.unmount());
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LivePlaybackTracker,
  PlaybackRequestGate,
  VideoRelayRecovery,
} from '../lib/playback_guard.mjs';

test('PlaybackRequestGate issues monotonic tickets and rejects stale concurrent operations', () => {
  const gate = new PlaybackRequestGate();
  assert.equal(gate.snapshot(), 0);
  const t1 = gate.next();
  const t2 = gate.next();
  assert.equal(t1, 1);
  assert.equal(t2, 2);
  assert.equal(gate.isCurrent(t1), false);
  assert.equal(gate.isCurrent(t2), true);
  assert.equal(gate.nextIfCurrent(t1), null);
  assert.equal(gate.snapshot(), 2);
  const t3 = gate.nextIfCurrent(t2);
  assert.equal(t3, 3);
  assert.equal(gate.isCurrent(t2), false);
  assert.equal(gate.isCurrent(t3), true);
});

test('LivePlaybackTracker ignores wrong room, headOnly, SERVER_CLOSED, and stale requestId; resets on pause/buffer; enforces 2-sample + 30s cooldown', () => {
  const t0 = 100000;
  const tracker = new LivePlaybackTracker(21452505, 1, t0);

  // Wrong room and headOnly ignored
  tracker.observe({ requestId: 10, mediaIdentity: 'room:999', phase: 'REQUEST', now: t0 + 1000 });
  tracker.observe({ requestId: 11, mediaIdentity: 'room:21452505', phase: 'REQUEST', headOnly: true, now: t0 + 1000 });
  assert.equal(tracker.requestId, -1);

  // Path 1: 30s missing request requires 2 consecutive samples + 30s cooldown
  assert.equal(tracker.recoveryReason({ now: t0 + 29999, connected: true, alive: false, playing: false, state: 1 }), null);
  assert.equal(tracker.recoveryReason({ now: t0 + 30000, connected: true, alive: false, playing: false, state: 1 }), null);
  assert.match(
    tracker.recoveryReason({ now: t0 + 31000, connected: true, alive: false, playing: false, state: 1 }),
    /未请求/
  );
  // Cooldown 30s blocks immediate retry even after 2 samples
  assert.equal(tracker.recoveryReason({ now: t0 + 40000, connected: true, alive: false, playing: false, state: 1 }), null);
  assert.equal(tracker.recoveryReason({ now: t0 + 45000, connected: true, alive: false, playing: false, state: 1 }), null);
  assert.match(
    tracker.recoveryReason({ now: t0 + 61000, connected: true, alive: false, playing: false, state: 1 }),
    /未请求/
  );

  // Valid request arrives, older requestId & SERVER_CLOSED ignored
  const tReq = t0 + 100000;
  tracker.observe({ requestId: 20, mediaIdentity: 'room:21452505', phase: 'REQUEST', now: tReq });
  assert.equal(tracker.requestId, 20);
  tracker.observe({ requestId: 19, mediaIdentity: 'room:21452505', phase: 'FAILURE', failure: 'NET', now: tReq + 500 });
  tracker.observe({ requestId: 20, mediaIdentity: 'room:21452505', phase: 'FAILURE', failure: 'SERVER_CLOSED', now: tReq + 600 });
  assert.equal(tracker.terminal, null);

  // Path 2: 45s stalled & stopped, pause(2)/buffering(6) reset samples
  tracker.observe({ requestId: 20, mediaIdentity: 'room:21452505', phase: 'PROGRESS', now: tReq + 1000 });
  assert.equal(tracker.recoveryReason({ now: tReq + 46000, connected: true, alive: false, playing: false, state: 1 }), null);
  // Pause (2) resets stoppedSamples
  assert.equal(tracker.recoveryReason({ now: tReq + 47000, connected: true, alive: true, playing: false, state: 2 }), null);
  assert.equal(tracker.stoppedSamples, 0);
  // First sample after pause is still null
  assert.equal(tracker.recoveryReason({ now: tReq + 48000, connected: true, alive: false, playing: false, state: 1 }), null);
  // Buffering (6) resets stoppedSamples
  assert.equal(tracker.recoveryReason({ now: tReq + 49000, connected: true, alive: true, playing: false, state: 6 }), null);
  assert.equal(tracker.stoppedSamples, 0);
  // Two consecutive stopped samples trigger stalled recovery
  assert.equal(tracker.recoveryReason({ now: tReq + 50000, connected: true, alive: false, playing: false, state: 1 }), null);
  assert.match(
    tracker.recoveryReason({ now: tReq + 51000, connected: true, alive: false, playing: false, state: 1 }),
    /停滞/
  );

  // Path 3: EOF terminal
  const tEof = tReq + 90000;
  tracker.observe({ requestId: 20, mediaIdentity: 'room:21452505', phase: 'END', now: tEof });
  assert.equal(tracker.terminal, 'EOF');
  assert.equal(tracker.recoveryReason({ now: tEof + 1000, connected: true, alive: false, playing: false, state: 1 }), null);
  assert.equal(tracker.recoveryReason({ now: tEof + 2000, connected: true, alive: false, playing: false, state: 1 }), 'EOF');
});

test('VideoRelayRecovery.mayCountStoppedSample enforces full truth table', () => {
  const ok = {
    connected: true,
    alive: false,
    playing: false,
    state: null,
    currentRequest: true,
    userStopped: false,
    resumeEnabled: true,
    observedPositionMs: 12000,
  };
  assert.equal(VideoRelayRecovery.mayCountStoppedSample(ok), true);
  assert.equal(VideoRelayRecovery.mayCountStoppedSample({ ...ok, state: 1 }), true);
  assert.equal(VideoRelayRecovery.mayCountStoppedSample({ ...ok, state: undefined }), true);

  // Every false condition must block counting
  assert.equal(VideoRelayRecovery.mayCountStoppedSample({ ...ok, connected: false }), false);
  assert.equal(VideoRelayRecovery.mayCountStoppedSample({ ...ok, alive: true }), false);
  assert.equal(VideoRelayRecovery.mayCountStoppedSample({ ...ok, alive: null }), false);
  assert.equal(VideoRelayRecovery.mayCountStoppedSample({ ...ok, playing: true }), false);
  assert.equal(VideoRelayRecovery.mayCountStoppedSample({ ...ok, state: 2 }), false);
  assert.equal(VideoRelayRecovery.mayCountStoppedSample({ ...ok, state: 3 }), false);
  assert.equal(VideoRelayRecovery.mayCountStoppedSample({ ...ok, state: 6 }), false);
  assert.equal(VideoRelayRecovery.mayCountStoppedSample({ ...ok, state: 0 }), false);
  assert.equal(VideoRelayRecovery.mayCountStoppedSample({ ...ok, currentRequest: false }), false);
  assert.equal(VideoRelayRecovery.mayCountStoppedSample({ ...ok, userStopped: true }), false);
  assert.equal(VideoRelayRecovery.mayCountStoppedSample({ ...ok, resumeEnabled: false }), false);
  assert.equal(VideoRelayRecovery.mayCountStoppedSample({ ...ok, observedPositionMs: 0 }), false);
  assert.equal(VideoRelayRecovery.mayCountStoppedSample({ ...ok, observedPositionMs: -1 }), false);
});

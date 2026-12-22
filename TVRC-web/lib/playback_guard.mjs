/**
 * Direct JS ports of Android TVRC's:
 * - PlaybackRequestGate.kt (monotonic ticket gate preventing stale async callbacks from overriding newer launches)
 * - LivePlayback.kt (single-stream live recovery tracker with 2-sample confirmation & 30s cooldown)
 * - VideoRelayRecovery (from PlaybackRelaySupport.kt: bounded VOD disconnect recovery)
 */

export class PlaybackRequestGate {
  constructor() {
    this._current = 0;
  }

  next() {
    this._current += 1;
    return this._current;
  }

  snapshot() {
    return this._current;
  }

  isCurrent(ticket) {
    return Number(ticket) === this._current;
  }

  nextIfCurrent(expected) {
    if (Number(expected) !== this._current) return null;
    this._current += 1;
    return this._current;
  }
}

export class LivePlaybackTracker {
  constructor(roomId, ticket, startedMs = Date.now()) {
    this.roomId = Number(roomId);
    this.ticket = Number(ticket);
    this.startedMs = startedMs;
    this.requestId = -1;
    this.terminal = null;
    this.stoppedSamples = 0;
    this.nextCheckMs = startedMs;
    this.lastTransferMs = startedMs;
    this.recoveryAllowed = false;
  }

  observe({ requestId, mediaIdentity, phase, failure = null, headOnly = false, now = Date.now() }) {
    if (headOnly || mediaIdentity !== `room:${this.roomId}`) return;
    if (phase === 'REQUEST' && requestId > this.requestId) {
      this.requestId = requestId;
    }
    if (requestId !== this.requestId || failure === 'SERVER_CLOSED') return;
    if (phase === 'REQUEST' || phase === 'FIRST_BYTE' || phase === 'PROGRESS') {
      this.lastTransferMs = now;
      this.terminal = null;
      this.stoppedSamples = 0;
      this.recoveryAllowed = false;
    }
    if (phase === 'END' || phase === 'FAILURE') {
      this.terminal = failure || 'EOF';
    }
  }

  recoveryReason({ now = Date.now(), connected, alive, playing, state }) {
    const missingRequest = this.requestId < 0 && now - this.startedMs >= 30000;
    const stalled =
      this.requestId >= 0 &&
      now - this.lastTransferMs >= 45000 &&
      (alive === false || state === 1 || state === 0);
    const stopped = alive === false || state === 1 || state === 0 || state === null || state === undefined;
    if (!connected || playing || !stopped || (!missingRequest && !stalled && !this.terminal)) {
      this.stoppedSamples = 0;
      this.recoveryAllowed = false;
      return null;
    }
    this.stoppedSamples += 1;
    if (this.stoppedSamples < 2 || now < this.nextCheckMs) return null;
    this.stoppedSamples = 0;
    this.nextCheckMs = now + 30000;
    this.recoveryAllowed = true;
    return this.terminal || (stalled ? '直播传输停滞且播放器已停止' : '电视未请求直播流');
  }
}

export const VideoRelayRecovery = {
  CONFIRMATIONS: 2,
  MAX_RETRIES: 3,

  mayCountStoppedSample({ connected, alive, playing, state, currentRequest, userStopped, resumeEnabled, observedPositionMs }) {
    return (
      Boolean(connected) &&
      Boolean(currentRequest) &&
      !userStopped &&
      Boolean(resumeEnabled) &&
      Number(observedPositionMs || 0) > 0 &&
      !playing &&
      alive === false &&
      (state === null || state === undefined || state === 1)
    );
  },
};

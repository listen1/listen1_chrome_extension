/* global getProviderByName getProviderNameByItemId i18next */
/* eslint-disable no-use-before-define, no-unused-vars */

const ProbeStatus = {
  CHECKING: 'checking',
  OK: 'ok',
  DEAD: 'dead',
  UNAVAILABLE: 'unavailable',
  SKIPPED: 'skipped',
};

const PROBE_TIMEOUT_MS = 5000;
const PROBE_CONCURRENCY = 3;

const PROBE_REASON_KEYS = {
  ok: '_PROBE_OK',
  removed: '_PROBE_REASON_REMOVED',
  restricted: '_PROBE_REASON_RESTRICTED',
  risk: '_PROBE_REASON_RISK',
  no_audio: '_PROBE_REASON_NO_AUDIO',
  media: '_PROBE_REASON_MEDIA',
  timeout: '_PROBE_REASON_TIMEOUT',
  network: '_PROBE_REASON_NETWORK',
  platform: '_PROBE_REASON_PLATFORM',
  skipped: '_PROBE_REASON_SKIPPED',
  unknown: '_PROBE_REASON_UNKNOWN',
};

const PROBE_STATUS_KEYS = {
  dead: '_PROBE_DEAD',
  unavailable: '_PROBE_UNAVAILABLE',
  skipped: '_PROBE_SKIPPED',
  ok: '_PROBE_OK',
};

/**
 * Race a promise against a timer without ever rejecting.
 * @returns {Promise<{value?: any, error?: any, timedOut?: boolean}>}
 */
function probeWithTimeout(promise, ms) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve({ timedOut: true });
      }
    }, ms);
    promise.then(
      (value) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve({ value });
        }
      },
      (error) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve({ error });
        }
      }
    );
  });
}

function probeByProvider(track, provider) {
  if (typeof provider.probe === 'function') {
    try {
      return Promise.resolve(provider.probe(track));
    } catch (e) {
      return Promise.resolve({
        status: ProbeStatus.UNAVAILABLE,
        reason: 'unknown',
      });
    }
  }
  return new Promise((resolve) => {
    try {
      provider.bootstrap_track(
        track,
        () => resolve({ status: ProbeStatus.OK, reason: 'ok' }),
        () => resolve({ status: ProbeStatus.DEAD, reason: 'platform' })
      );
    } catch (e) {
      resolve({ status: ProbeStatus.UNAVAILABLE, reason: 'unknown' });
    }
  });
}

/**
 * Probe a single track. Never rejects.
 * @returns {Promise<{status: string, reason: string}>}
 */
function probeTrack(track) {
  const source = track.source || getProviderNameByItemId(track.id);
  if (!source || source === 'localmusic' || source === 'myplaylist') {
    return Promise.resolve({ status: ProbeStatus.SKIPPED, reason: 'skipped' });
  }
  const provider = getProviderByName(source);
  if (!provider) {
    return Promise.resolve({ status: ProbeStatus.SKIPPED, reason: 'skipped' });
  }
  return probeWithTimeout(
    probeByProvider(track, provider),
    PROBE_TIMEOUT_MS
  ).then((result) => {
    if (result.timedOut) {
      return { status: ProbeStatus.UNAVAILABLE, reason: 'timeout' };
    }
    if (result.error) {
      return { status: ProbeStatus.UNAVAILABLE, reason: 'network' };
    }
    return (
      result.value || { status: ProbeStatus.UNAVAILABLE, reason: 'unknown' }
    );
  });
}

function probeResultText(result) {
  const status = (result && result.status) || 'unknown';
  if (status === ProbeStatus.OK) {
    return i18next.t('_PROBE_OK');
  }
  const statusKey = PROBE_STATUS_KEYS[status];
  const reasonKey =
    PROBE_REASON_KEYS[(result && result.reason) || 'unknown'] ||
    PROBE_REASON_KEYS.unknown;
  return i18next.t('_PROBE_TEXT', {
    status: i18next.t(statusKey || PROBE_REASON_KEYS.unknown),
    reason: i18next.t(reasonKey),
  });
}

/**
 * Probe every track with a small worker pool.
 * @param {Array} tracks
 * @param {Function} onUpdate called as (track, result, done, total)
 * @param {Function} isCancelled polled before each track; stops picking new work
 * @returns {Promise<Array>} results in input order
 */
function probeTracks(tracks, onUpdate, isCancelled) {
  const results = new Array(tracks.length);
  let cursor = 0;
  let done = 0;
  const total = tracks.length;

  const runNext = () => {
    if (cursor >= total) {
      return Promise.resolve();
    }
    if (typeof isCancelled === 'function' && isCancelled()) {
      return Promise.resolve();
    }
    const index = cursor;
    cursor += 1;
    const track = tracks[index];
    return probeTrack(track).then((result) => {
      results[index] = result;
      done += 1;
      if (typeof onUpdate === 'function') {
        onUpdate(track, result, done, total);
      }
      return runNext();
    });
  };

  const workers = [];
  const workerCount = Math.min(PROBE_CONCURRENCY, total);
  for (let i = 0; i < workerCount; i += 1) {
    workers.push(runNext());
  }
  return Promise.all(workers).then(() => results);
}

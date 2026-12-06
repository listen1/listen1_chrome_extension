/**
 * Zero dependency logic tests.
 *
 *   node test/logic.test.mjs
 *
 * Only pure logic is covered here (metadata overlay, bilibili stream picking,
 * declarativeNetRequest rules). UI behaviour is verified manually in a browser.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let passed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ok   ${name}`);
  } catch (error) {
    failures.push({ name, error });
    console.log(`  FAIL ${name}`);
    console.log(`       ${error.message}`);
  }
}

// Values coming out of vm contexts have a different Object/Array prototype, so
// compare them through JSON instead of assert.deepStrictEqual.
function same(actual, expected) {
  assert.equal(JSON.stringify(actual), JSON.stringify(expected));
}

function readJson(relativePath) {
  const raw = fs.readFileSync(path.join(ROOT, relativePath), 'utf8');
  // zh-TC.json ships with a UTF-8 BOM
  return JSON.parse(raw.replace(/^\uFEFF/, ''));
}

function createLocalStorage() {
  const data = {};
  return {
    data,
    getObject(key) {
      return data[key] === undefined ? null : JSON.parse(data[key]);
    },
    setObject(key, value) {
      data[key] = JSON.stringify(value);
    },
  };
}

const PROVIDER_BY_PREFIX = {
  ne: 'netease',
  qq: 'qq',
  kg: 'kugou',
  kw: 'kuwo',
  bi: 'bilibili',
  mg: 'migu',
  th: 'taihe',
  lm: 'localmusic',
  my: 'myplaylist',
};

function loadInContext(relativePath, exportName, extraGlobals = {}) {
  const source = fs.readFileSync(path.join(ROOT, relativePath), 'utf8');
  const context = vm.createContext({
    console,
    setTimeout,
    clearTimeout,
    URL,
    fetch: undefined,
    AbortController: undefined,
    getProviderNameByItemId: (id) => PROVIDER_BY_PREFIX[id.slice(0, 2)],
    ...extraGlobals,
  });
  vm.runInContext(
    `${source}\n;globalThis.${exportName} = ${exportName};`,
    context
  );
  return context;
}

console.log('\nTrackMeta');

const trackMetaContext = loadInContext('js/track_meta.js', 'TrackMeta', {
  localStorage: createLocalStorage(),
});
const { TrackMeta } = trackMetaContext;

test('keyOf uses the explicit source', () => {
  assert.equal(
    TrackMeta.keyOf({ id: 'netrack_1', source: 'netease' }),
    'netease:netrack_1'
  );
});

test('keyOf falls back to the id prefix', () => {
  assert.equal(
    TrackMeta.keyOf({ id: 'bitrack_v_BV1rJqgYhEbS-27265469611' }),
    'bilibili:bitrack_v_BV1rJqgYhEbS-27265469611'
  );
});

test('keyOf returns an empty key for malformed tracks', () => {
  assert.equal(TrackMeta.keyOf(null), '');
  assert.equal(TrackMeta.keyOf({}), '');
});

test('set + apply overrides the visible fields and keeps the original', () => {
  const song = {
    id: 'netrack_9',
    source: 'netease',
    title: 'Old',
    artist: 'A',
  };
  TrackMeta.set(song, { title: ' New title ', artist: '' });
  const stored = TrackMeta.get(song);
  assert.deepEqual(stored, { title: 'New title' });

  TrackMeta.apply(song);
  assert.equal(song.title, 'New title');
  assert.equal(song.artist, 'A');
  assert.equal(song.metaOriginal.title, 'Old');
});

test('applying an empty override restores the original values', () => {
  const song = {
    id: 'netrack_9',
    source: 'netease',
    title: 'New title',
    artist: 'A',
  };
  song.metaOriginal = { title: 'Old', artist: 'A' };
  song.metaOverride = true;
  TrackMeta.clear(song);
  TrackMeta.apply(song);
  assert.equal(song.title, 'Old');
  assert.equal(song.metaOverride, undefined);
});

test('set with only blank values removes the override entry', () => {
  const song = { id: 'netrack_10', source: 'netease', title: 'T' };
  TrackMeta.set(song, { title: 'X' });
  TrackMeta.set(song, { title: '   ', album: '' });
  assert.equal(TrackMeta.get(song), null);
});

test('lyric override is returned separately', () => {
  const song = { id: 'netrack_11', source: 'netease', title: 'T' };
  assert.equal(TrackMeta.lyric(song), '');
  TrackMeta.set(song, { lyric: '[00:01.00]hello' });
  assert.equal(TrackMeta.lyric(song), '[00:01.00]hello');
});

console.log('\nbilibili stream helpers');

const bilibiliContext = loadInContext('js/provider/bilibili.js', 'bilibili', {
  axios: { get: () => Promise.resolve({ data: {} }) },
  localStorage: createLocalStorage(),
  DOMParser: class {},
});
const { bilibili } = bilibiliContext;

const dashSample = {
  audio: [
    { id: 30216, codecs: 'mp4a.40.5', bandwidth: 54657, baseUrl: 'he-aac' },
    { id: 30232, codecs: 'mp4a.40.2', bandwidth: 105418, baseUrl: 'aac-mid' },
    {
      id: 30280,
      codecs: 'mp4a.40.2',
      bandwidth: 183378,
      baseUrl: 'aac-high',
      backupUrl: ['aac-high-b1', 'aac-high-b2'],
    },
  ],
};

test('prefers AAC-LC over HE-AAC', () => {
  assert.equal(bilibili.bi_pick_audio(dashSample).url, 'aac-high');
});

test('keeps the backup urls of the chosen stream', () => {
  same(bilibili.bi_pick_audio(dashSample).urls, [
    'aac-high',
    'aac-high-b1',
    'aac-high-b2',
  ]);
});

test('falls back to the highest bitrate when no AAC-LC exists', () => {
  const dash = {
    audio: [
      { id: 30216, codecs: 'mp4a.40.5', bandwidth: 54657, baseUrl: 'low' },
      { id: 30250, codecs: 'ec-3', bandwidth: 400000, baseUrl: 'dolby' },
    ],
  };
  assert.equal(bilibili.bi_pick_audio(dash).url, 'dolby');
});

test('returns null when there is nothing to play', () => {
  assert.equal(bilibili.bi_pick_audio(null), null);
  assert.equal(bilibili.bi_pick_audio({ audio: [] }), null);
  assert.equal(
    bilibili.bi_pick_audio({ audio: [{ id: 30216, bandwidth: 1 }] }),
    null
  );
});

test('maps response codes to dead / transient reasons', () => {
  assert.equal(bilibili.bi_reason_of({ code: 0 }), null);
  same(bilibili.bi_reason_of({ code: -404 }), {
    reason: 'removed',
    dead: true,
  });
  same(bilibili.bi_reason_of({ code: 62002 }), {
    reason: 'removed',
    dead: true,
  });
  same(bilibili.bi_reason_of({ code: -403 }), {
    reason: 'restricted',
    dead: true,
  });
  same(bilibili.bi_reason_of({ code: -412 }), { reason: 'risk', dead: false });
  same(bilibili.bi_reason_of({ code: 412 }), { reason: 'risk', dead: false });
  same(bilibili.bi_reason_of({ code: 'timeout' }), {
    reason: 'timeout',
    dead: false,
  });
  same(bilibili.bi_reason_of({ code: 'network' }), {
    reason: 'network',
    dead: false,
  });
});

console.log('\nnetwork rules');

const staticRules = readJson('rules_1.json');

test('static rule ids are unique', () => {
  const ids = staticRules.map((rule) => rule.id);
  assert.equal(new Set(ids).size, ids.length);
});

test('no static rule rewrites the referer of unknown domains', () => {
  // A static catch all rule would also rewrite the referer of unrelated sites
  // in the same browser profile, so every static rule must stay url scoped.
  const globalRules = staticRules.filter((rule) => !rule.condition.urlFilter);
  same(globalRules, []);
});

const networkRulesContext = loadInContext(
  'js/network_rules.js',
  'NetworkRules',
  { chrome: undefined }
);
const { NetworkRules } = networkRulesContext;

test('the session rule is scoped to this extension', () => {
  const rule = NetworkRules.buildRefererRule('abcdefghijklmnop');
  same(rule.condition.initiatorDomains, ['abcdefghijklmnop']);
  same(rule.condition.resourceTypes, ['media', 'xmlhttprequest']);
  assert.equal(
    rule.action.requestHeaders[0].value,
    'https://www.bilibili.com/'
  );
});

test('the session rule excludes every other provider', () => {
  const rule = NetworkRules.buildRefererRule('abcdefghijklmnop');
  [
    '163.com',
    'qq.com',
    'kugou.com',
    'kuwo.cn',
    'migu.cn',
    'taihe.com',
    'dmhmusic.com',
  ].forEach((domain) =>
    assert.ok(rule.condition.excludedRequestDomains.includes(domain), domain)
  );
});

// Netease serves audio from music.126.net, not from 163.com. Missing this made
// the extension stamp a bilibili referer on netease playback.
test('netease audio host is excluded', () => {
  const rule = NetworkRules.buildRefererRule('abcdefghijklmnop');
  const excluded = rule.condition.excludedRequestDomains;
  assert.ok(excluded.includes('126.net'));
  assert.equal(excluded.includes('bilivideo.com'), false);
});

test('bilibili media domains are not excluded', () => {
  const rule = NetworkRules.buildRefererRule('abcdefghijklmnop');
  assert.equal(
    rule.condition.excludedRequestDomains.filter(
      (domain) => domain.indexOf('bilivideo') !== -1
    ).length,
    0
  );
});

console.log('\ni18n keys');

const locales = ['zh-CN', 'zh-TC', 'en-US', 'fr-FR', 'ko-KR', 'pt-BR'];
const requiredKeys = [
  '_DETECT',
  '_DETECTING',
  '_DETECT_DONE_NOTICE',
  '_PROBE_TEXT',
  '_PROBE_DEAD',
  '_PROBE_UNAVAILABLE',
  '_PROBE_SKIPPED',
  '_PROBE_REASON_REMOVED',
  '_PROBE_REASON_RESTRICTED',
  '_PROBE_REASON_RISK',
  '_PROBE_REASON_NO_AUDIO',
  '_PROBE_REASON_MEDIA',
  '_PROBE_REASON_TIMEOUT',
  '_PROBE_REASON_NETWORK',
  '_PROBE_REASON_PLATFORM',
  '_PROBE_REASON_UNKNOWN',
  '_EDIT_TRACK',
  '_TRACK_TITLE',
  '_TRACK_ARTIST',
  '_TRACK_ALBUM',
  '_TRACK_COVER',
  '_TRACK_LYRIC',
  '_TRACK_RESET',
  '_TRACK_LOCAL_ONLY',
];

locales.forEach((locale) => {
  test(`${locale} defines every new key`, () => {
    const bundle = readJson(path.join('i18n', `${locale}.json`));
    const missing = requiredKeys.filter((key) => !bundle[key]);
    same(missing, []);
  });
});

async function asyncTest(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ok   ${name}`);
  } catch (error) {
    failures.push({ name, error });
    console.log(`  FAIL ${name}`);
    console.log(`       ${error.message}`);
  }
}

async function runAsyncChecks() {
  console.log('\ntrack metadata');

  const metaContext = loadInContext('js/track_meta.js', 'TrackMeta', {
    localStorage: createLocalStorage(),
    URL,
  });
  const { TrackMeta: Meta } = metaContext;

  test('clearing a field restores the original value', () => {
    const track = {
      id: 'netrack_1',
      source: 'netease',
      title: 'Original',
      artist: 'A',
      album: 'B',
      img_url: 'https://example.com/c.jpg',
    };
    Meta.set(track, { title: 'Edited', artist: 'A' });
    Meta.apply(track);
    assert.equal(track.title, 'Edited');
    Meta.set(track, { artist: 'A' });
    Meta.apply(track);
    assert.equal(track.title, 'Original');
    assert.equal(track.artist, 'A');
  });

  test('img_url only accepts http and https', () => {
    const track = { id: 'netrack_2', source: 'netease' };
    Meta.set(track, { img_url: 'javascript:alert(1)' });
    assert.equal(Meta.get(track), null);
    Meta.set(track, { img_url: 'data:image/png;base64,AAAA' });
    assert.equal(Meta.get(track), null);
    Meta.set(track, { img_url: 'https://example.com/ok.png' });
    assert.equal(Meta.get(track).img_url, 'https://example.com/ok.png');
  });

  test('internal fields are stripped before persisting', () => {
    const track = {
      id: 'netrack_3',
      source: 'netease',
      title: 'T',
      probeState: { status: 'dead' },
      metaOriginal: { title: 'Original' },
    };
    const playlist = { info: { id: 'myplaylist_1' }, tracks: [track] };
    const copy = Meta.stripPlaylist(playlist);
    assert.equal(copy.tracks[0].probeState, undefined);
    assert.equal(copy.tracks[0].metaOriginal, undefined);
    assert.equal(copy.tracks[0].title, 'T');
    // the live object keeps its in-memory state
    assert.equal(track.probeState.status, 'dead');
  });

  console.log('\ntrack detector');

  const detectorContext = loadInContext('js/detector.js', 'probeTracks', {
    getProviderByName: () => ({
      probe: () =>
        new Promise((resolve) =>
          setTimeout(() => resolve({ status: 'ok', reason: 'ok' }), 5)
        ),
    }),
    i18next: { t: (key) => key },
  });

  await asyncTest('cancelling a run stops picking new tracks', async () => {
    const tracks = Array.from({ length: 20 }, (unused, index) => ({
      id: `netrack_${index}`,
      source: 'netease',
    }));
    let started = 0;
    let cancelled = false;
    const results = await detectorContext.probeTracks(
      tracks,
      () => {
        started += 1;
        if (started === 2) {
          cancelled = true;
        }
      },
      () => cancelled
    );
    assert.equal(results.length, 20);
    assert.ok(started <= 6, `only ${started} tracks should have started`);
  });

  const throwingContext = loadInContext('js/detector.js', 'probeTracks', {
    getProviderByName: () => ({
      probe: () => {
        throw new Error('boom');
      },
    }),
    i18next: { t: (key) => key },
  });

  await asyncTest('a provider that throws is reported, not fatal', async () => {
    const results = await throwingContext.probeTracks([
      { id: 'netrack_1', source: 'netease' },
    ]);
    assert.equal(results[0].status, 'unavailable');
  });

  console.log('\nbilibili endpoint fallback');

  // A context whose api calls always answer "fine", so the only thing that can
  // produce a failure is the cooldown logic itself.
  const plainCalls = [];
  const fallbackContext = loadInContext('js/provider/bilibili.js', 'bilibili', {
    axios: {
      get: (url) => {
        plainCalls.push(url);
        return Promise.resolve({ data: { code: 0, data: { title: 'plain' } } });
      },
    },
    localStorage: createLocalStorage(),
    DOMParser: class {},
  });
  const fb = fallbackContext.bilibili;

  await asyncTest(
    'a wbi cooldown does not block the unsigned endpoint',
    async () => {
      fb.bi_set_risk_cooldown('wbi');
      const result = await fb.bi_schedule(() => Promise.resolve('ran'));
      assert.equal(result, 'ran');
    }
  );

  await asyncTest('the cooled endpoint is dropped, not bypassed', async () => {
    const result = await fb.bi_schedule(() => Promise.resolve('ran'), {
      scheme: 'wbi',
    });
    same(result, { code: 412, cooled: true });
  });

  await asyncTest(
    'bi_view falls back to the unsigned endpoint during a wbi cooldown',
    async () => {
      plainCalls.length = 0;
      const view = await fb.bi_view('BV1fallback1');
      assert.equal(view.code, 0);
      assert.equal(view.data.title, 'plain');
      assert.ok(
        plainCalls.some(
          (url) =>
            url ===
            'https://api.bilibili.com/x/web-interface/view?bvid=BV1fallback1'
        )
      );
    }
  );

  await asyncTest('a plain cooldown stops the fallback too', async () => {
    fb.bi_set_risk_cooldown('plain');
    plainCalls.length = 0;
    const view = await fb.bi_view('BV1fallback2');
    assert.equal(view.code, 412);
    same(plainCalls, []);
  });
}

runAsyncChecks().then(() => {
  console.log(`\n${passed} passed, ${failures.length} failed\n`);
  if (failures.length > 0) {
    process.exit(1);
  }
});

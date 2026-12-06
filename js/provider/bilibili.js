let wbi_key = null;
let wbi_key_at = 0;
/* global getParameterByName */
// eslint-disable-next-line no-unused-vars
/* global cookieSet cookieGet */

const BI_REQUEST_TIMEOUT = 8000;
const BI_PROBE_TIMEOUT = 4000;
// Bilibili risk control (HTTP 412) is triggered by request bursts. Space the
// api calls out and stop calling entirely for a while once we get a 412.
const BI_MIN_INTERVAL = 350;
const BI_RISK_COOLDOWN = 30000;
// WBI keys rotate, so a page that stays open for hours must not keep signing
// with the key it fetched at startup.
const BI_WBI_KEY_TTL = 10 * 60 * 1000;
// -352 / -401 mean "the signature did not check out", not "this track is gone".
const BI_WBI_STALE_CODES = [-352, -401];
// Resolved urls are valid for a while; reusing them keeps playback from firing
// two more api calls right after a playlist check.
const BI_URL_CACHE_TTL = 5 * 60 * 1000;
const BI_URL_CACHE_MAX = 200;
// -404: 稿件不存在, 62002/62004: 稿件不可见
const BI_DEAD_CODES = [-404, 62002, 62004];
// -403: 权限/地区/付费限制
const BI_RESTRICTED_CODES = [-403, 403];
// 风控、限流：属于临时性问题，不能判定为失效
const BI_TRANSIENT_CODES = [-412, 412, -352, 509];
const BI_RISK_COOLDOWN_STATE = {
  lastCall: 0,
  queue: Promise.resolve(),
  // Risk control is per endpoint: bilibili can 412 the unsigned endpoints while
  // the signed ones still answer, and the other way round. Cooling both would
  // take playback down even though only one of them is actually blocked.
  wbi: 0,
  plain: 0,
};
const BI_URL_CACHE = new Map();
// eslint-disable-next-line no-unused-vars
class bilibili {
  static htmlDecode(value) {
    const parser = new DOMParser();
    return parser.parseFromString(value, 'text/html').body.textContent;
  }

  static fetch_wbi_key() {
    return bilibili
      .bi_get('https://api.bilibili.com/x/web-interface/nav')
      .then((json_content) => {
        const wbi =
          json_content && json_content.data && json_content.data.wbi_img;
        if (!wbi) {
          throw new Error('wbi key unavailable');
        }
        const { img_url } = wbi;
        const { sub_url } = wbi;
        return {
          img_key: img_url.slice(
            img_url.lastIndexOf('/') + 1,
            img_url.lastIndexOf('.')
          ),
          sub_key: sub_url.slice(
            sub_url.lastIndexOf('/') + 1,
            sub_url.lastIndexOf('.')
          ),
        };
      });
  }

  static clear_wbi_key() {
    wbi_key = null;
    wbi_key_at = 0;
  }

  static get_wbi_key() {
    if (wbi_key && Date.now() - wbi_key_at < BI_WBI_KEY_TTL) {
      return Promise.resolve(wbi_key);
    }
    return bilibili.fetch_wbi_key().then((key) => {
      wbi_key = key;
      wbi_key_at = Date.now();
      return key;
    });
  }

  static enc_wbi(params) {
    return bilibili.get_wbi_key().then(({ img_key, sub_key }) => {
      const mixinKeyEncTab = [
        46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5,
        49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24,
        55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63,
        57, 62, 11, 36, 20, 34, 44, 52,
      ];

      // 对 imgKey 和 subKey 进行字符顺序打乱编码
      function get_mixin_key(original) {
        let temp = '';
        mixinKeyEncTab.forEach((n) => {
          temp += original[n];
        });
        return temp.slice(0, 32);
      }

      const mixin_key = get_mixin_key(img_key + sub_key);
      const curr_time = Math.round(Date.now() / 1000);
      const chr_filter = /[!'()*]/g;
      const query = [];
      Object.assign(params, { wts: curr_time }); // 添加 wts 字段
      // 按照 key 重排参数
      Object.keys(params)
        .sort()
        .forEach((key) => {
          query.push(
            `${encodeURIComponent(key)}=${encodeURIComponent(
              // 过滤 value 中的 "!'()*" 字符
              params[key].toString().replace(chr_filter, '')
            )}`
          );
        });
      const query_string = query.join('&');
      const wbi_sign = window.forge.md5
        .create()
        .update(window.forge.util.encodeUtf8(query_string + mixin_key))
        .digest()
        .toHex();
      return `${query_string}&w_rid=${wbi_sign}`;
    });
  }

  static wrap_wbi_request(url, params) {
    return bilibili
      .enc_wbi(params)
      .then((query_string) => {
        const target_url = `${url}?${query_string}`;
        return axios.get(target_url);
      })
      .catch(() => {
        // 失败时进行一次清空 wbi_key 后的重试，避免因为 wbi_key 过期导致的错误
        bilibili.clear_wbi_key();
        return bilibili
          .enc_wbi(params)
          .then((query_string) => {
            const target_url = `${url}?${query_string}`;
            return axios.get(target_url);
          })
          .catch(() => undefined);
      });
  }

  static bi_convert_song(song_info) {
    const track = {
      id: `bitrack_${song_info.id}`,
      title: song_info.title,
      artist: song_info.uname,
      artist_id: `biartist_${song_info.uid}`,
      source: 'bilibili',
      source_url: `https://www.bilibili.com/audio/au${song_info.id}`,
      img_url: song_info.cover,
      // url: song_info.id,
      lyric_url: song_info.lyric,
    };
    return track;
  }

  static bi_convert_song2(song_info) {
    let imgUrl = song_info.pic;
    if (imgUrl.startsWith('//')) {
      imgUrl = `https:${imgUrl}`;
    }
    const track = {
      id: `bitrack_v_${song_info.bvid}`,
      title: this.htmlDecode(song_info.title),
      artist: this.htmlDecode(song_info.author),
      artist_id: `biartist_v_${song_info.mid}`,
      source: 'bilibili',
      source_url: `https://www.bilibili.com/${song_info.bvid}`,
      img_url: imgUrl,
    };
    return track;
  }

  static show_playlist(url) {
    let offset = getParameterByName('offset', url);
    if (offset === undefined) {
      offset = 0;
    }
    const page = offset / 20 + 1;
    const target_url = `https://www.bilibili.com/audio/music-service-c/web/menu/hit?ps=20&pn=${page}`;
    return {
      success: (fn) => {
        axios.get(target_url).then((response) => {
          const { data } = response.data.data;
          const result = data.map((item) => ({
            cover_img_url: item.cover,
            title: item.title,
            id: `biplaylist_${item.menuId}`,
            source_url: `https://www.bilibili.com/audio/am${item.menuId}`,
          }));
          return fn({
            result,
          });
        });
      },
    };
  }

  static bi_get_playlist(url) {
    const list_id = getParameterByName('list_id', url).split('_').pop();
    const target_url = `https://www.bilibili.com/audio/music-service-c/web/menu/info?sid=${list_id}`;
    return {
      success: (fn) => {
        axios.get(target_url).then((response) => {
          const { data } = response.data;
          const info = {
            cover_img_url: data.cover,
            title: data.title,
            id: `biplaylist_${list_id}`,
            source_url: `https://www.bilibili.com/audio/am${list_id}`,
          };
          const target = `https://www.bilibili.com/audio/music-service-c/web/song/of-menu?pn=1&ps=100&sid=${list_id}`;
          axios.get(target).then((res) => {
            const tracks = res.data.data.data.map((item) =>
              this.bi_convert_song(item)
            );
            return fn({
              info,
              tracks,
            });
          });
        });
      },
    };
  }

  // eslint-disable-next-line no-unused-vars
  static bi_album(url) {
    return {
      success: (fn) =>
        fn({
          tracks: [],
          info: {},
        }),
      // bilibili havn't album
      // const album_id = getParameterByName('list_id', url).split('_').pop();
      // const target_url = '';
      // axios.get(target_url).then((response) => {
      //   const data = response.data;
      //   const info = {};
      //   const tracks = [];
      //   return fn({
      //     tracks,
      //     info,
      //   });
      // });
    };
  }

  static bi_track(url) {
    const track_id = getParameterByName('list_id', url).split('_').pop();
    return {
      success: (fn) => {
        const target_url = `https://api.bilibili.com/x/web-interface/view?bvid=${track_id}`;
        axios.get(target_url).then((response) => {
          const info = {
            cover_img_url: response.data.data.pic,
            title: response.data.data.title,
            id: `bitrack_v_${track_id}`,
            source_url: `https://www.bilibili.com/${track_id}`,
          };
          const author = response.data.data.owner;
          const default_img = response.data.data.pic;
          const tracks = response.data.data.pages.map((item) =>
            this.bi_convert_song3(item, track_id, author, default_img)
          );
          return fn({
            tracks,
            info,
          });
        });
      },
    };
  }

  static bi_convert_song3(song_info, bvid, author, default_img) {
    let imgUrl = song_info.first_frame;
    if (imgUrl === undefined) {
      imgUrl = default_img;
    } else if (imgUrl.startsWith('//')) {
      imgUrl = `https:${imgUrl}`;
    }
    const track = {
      id: `bitrack_v_${bvid}-${song_info.cid}`,
      title: this.htmlDecode(song_info.part),
      artist: this.htmlDecode(author.name),
      artist_id: `biartist_v_${author.mid}`,
      source: 'bilibili',
      source_url: `https://www.bilibili.com/${bvid}/?p=${song_info.page}`,
      img_url: imgUrl,
    };
    return track;
  }

  static bi_artist(url) {
    const artist_id = getParameterByName('list_id', url).split('_').pop();

    return {
      success: (fn) => {
        let target_url;
        bilibili
          .wrap_wbi_request('https://api.bilibili.com/x/space/wbi/acc/info', {
            mid: artist_id,
          })
          .then((response) => {
            if (!response || !response.data || !response.data.data) {
              // The signed request resolves to undefined when both attempts
              // fail; without this guard the access below throws and fn
              // never runs.
              fn({ tracks: [], info: { title: '' } });
              return undefined;
            }
            const info = {
              cover_img_url: response.data.data.face,
              title: response.data.data.name,
              id: `biartist_${artist_id}`,
              source_url: `https://space.bilibili.com/${artist_id}/#/audio`,
            };
            if (getParameterByName('list_id', url).split('_').length === 3) {
              return bilibili
                .wrap_wbi_request(
                  'https://api.bilibili.com/x/space/wbi/arc/search',
                  {
                    mid: artist_id,
                    pn: 1,
                    ps: 25,
                    order: 'click',
                    index: 1,
                  }
                )
                .then((res) => {
                  const tracks = res.data.data.list.vlist.map((item) =>
                    this.bi_convert_song2(item)
                  );
                  return fn({
                    tracks,
                    info,
                  });
                });
            }
            target_url = `https://api.bilibili.com/audio/music-service-c/web/song/upper?pn=1&ps=0&order=2&uid=${artist_id}`;
            return axios.get(target_url).then((res) => {
              const tracks = res.data.data.data.map((item) =>
                this.bi_convert_song(item)
              );
              return fn({
                tracks,
                info,
              });
            });
          });
      },
    };
  }

  static parse_url(url) {
    let result;
    const match = /\/\/www.bilibili.com\/audio\/am([0-9]+)/.exec(url);
    if (match != null) {
      const playlist_id = match[1];
      result = {
        type: 'playlist',
        id: `biplaylist_${playlist_id}`,
      };
    }
    return {
      success: (fn) => {
        fn(result);
      },
    };
  }

  static bi_set_risk_cooldown(scheme) {
    BI_RISK_COOLDOWN_STATE[scheme === 'wbi' ? 'wbi' : 'plain'] =
      Date.now() + BI_RISK_COOLDOWN;
  }

  static bi_is_cooled(scheme) {
    return (
      Date.now() < BI_RISK_COOLDOWN_STATE[scheme === 'wbi' ? 'wbi' : 'plain']
    );
  }

  /**
   * Run an api call through a serial queue with a minimum gap between calls.
   * While the cooldown of that endpoint is active the call is not sent at all,
   * which keeps a burst from turning into a much longer ban.
   *
   * The cooldown is tracked per endpoint (`scheme` is `wbi` or `plain`), so a
   * 412 on one of them does not block the way out through the other one.
   */
  static bi_schedule(task, options) {
    const scheme = options && options.scheme === 'wbi' ? 'wbi' : 'plain';
    const run = () => {
      if (bilibili.bi_is_cooled(scheme)) {
        return Promise.resolve({ code: 412, cooled: true });
      }
      const wait = Math.max(
        0,
        BI_RISK_COOLDOWN_STATE.lastCall + BI_MIN_INTERVAL - Date.now()
      );
      return new Promise((resolve) => setTimeout(resolve, wait)).then(() => {
        BI_RISK_COOLDOWN_STATE.lastCall = Date.now();
        return task();
      });
    };
    const next = BI_RISK_COOLDOWN_STATE.queue.then(run, run);
    BI_RISK_COOLDOWN_STATE.queue = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  static bi_get(target_url, timeout, options) {
    const scheme = options && options.scheme === 'wbi' ? 'wbi' : 'plain';
    return bilibili.bi_schedule(
      () =>
        axios
          .get(target_url, {
            timeout: timeout || BI_REQUEST_TIMEOUT,
            responseType: 'json',
            withCredentials: true,
          })
          .then((response) => {
            const { data } = response;
            if (data && data.code === -412) {
              bilibili.bi_set_risk_cooldown(scheme);
            }
            return data;
          })
          .catch((err) => {
            const status = err && err.response ? err.response.status : 0;
            if (status === 412) {
              bilibili.bi_set_risk_cooldown(scheme);
              return { code: 412 };
            }
            if (err && err.code === 'ECONNABORTED') {
              return { code: 'timeout' };
            }
            return { code: 'network' };
          }),
      { scheme }
    );
  }

  /**
   * Translate a bilibili response into a normalized failure reason.
   * Returns null when the response is fine.
   */
  static bi_reason_of(response) {
    const code = response ? response.code : 'network';
    if (code === 0) {
      return null;
    }
    if (code === 'timeout') {
      return { reason: 'timeout', dead: false };
    }
    if (code === 'network') {
      return { reason: 'network', dead: false };
    }
    if (BI_DEAD_CODES.indexOf(code) !== -1) {
      return { reason: 'removed', dead: true };
    }
    if (BI_RESTRICTED_CODES.indexOf(code) !== -1) {
      return { reason: 'restricted', dead: true };
    }
    if (BI_TRANSIENT_CODES.indexOf(code) !== -1) {
      return { reason: 'risk', dead: false };
    }
    return { reason: 'unknown', dead: false };
  }

  /**
   * Pick the best DASH audio stream: prefer AAC-LC (mp4a.40.2) and, inside
   * that group, the highest bitrate. `dash.audio[0]` is not ordered by quality,
   * so taking the first entry may silently downgrade to 64kbps HE-AAC.
   */
  static bi_pick_audio(dash) {
    const audios = dash && Array.isArray(dash.audio) ? dash.audio.slice() : [];
    if (audios.length === 0) {
      return null;
    }
    const aac_lc = audios.filter((item) => item.codecs === 'mp4a.40.2');
    const pool = aac_lc.length > 0 ? aac_lc : audios;
    pool.sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0));
    const best = pool[0];
    const urls = [best.baseUrl]
      .concat(best.backupUrl || [])
      .filter((url) => typeof url === 'string' && url.length > 0);
    if (urls.length === 0) {
      return null;
    }
    return { id: best.id, url: urls[0], urls };
  }

  /**
   * Check whether a media URL is really fetchable. The extension holds broad
   * host permissions and the declarativeNetRequest rules attach the referer
   * bilibili expects, so a plain fetch mirrors what the <audio> element does.
   *
   * Resolves to 'ok' | 'bad' | 'unknown'. 'unknown' means "could not tell"
   * (no fetch, CORS, network error) and must never be reported as a failure.
   */
  static bi_probe_url(url, timeout) {
    if (typeof fetch !== 'function' || !url) {
      return Promise.resolve('unknown');
    }
    const controller =
      typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller
      ? setTimeout(() => controller.abort(), timeout || BI_PROBE_TIMEOUT)
      : null;
    return fetch(url, {
      method: 'GET',
      headers: { Range: 'bytes=0-1' },
      cache: 'no-store',
      signal: controller ? controller.signal : undefined,
    })
      .then((response) => {
        if (response.body && typeof response.body.cancel === 'function') {
          response.body.cancel().catch(() => {});
        }
        const { status } = response;
        if (status === 200 || status === 206 || status === 304) {
          // An expired url sometimes answers 200 with an html error page
          // instead of failing, which would mark a dead track as playable.
          const type = response.headers.get('content-type') || '';
          return /text\/html/i.test(type) ? 'bad' : 'ok';
        }
        if (
          status === 403 ||
          status === 404 ||
          status === 410 ||
          status >= 500
        ) {
          return 'bad';
        }
        return 'unknown';
      })
      .catch(() => 'unknown')
      .then((verdict) => {
        if (timer) {
          clearTimeout(timer);
        }
        return verdict;
      });
  }

  static bi_first_playable(urls, index, fallback) {
    const current = index || 0;
    if (current >= urls.length) {
      return Promise.resolve(fallback || '');
    }
    return bilibili.bi_probe_url(urls[current]).then((verdict) => {
      if (verdict === 'ok') {
        return urls[current];
      }
      const nextFallback =
        fallback || (verdict === 'unknown' ? urls[current] : '');
      return bilibili.bi_first_playable(urls, current + 1, nextFallback);
    });
  }

  /**
   * Call a bilibili api through the WBI signature scheme. Bilibili switches the
   * legacy unsigned `x/web-interface/view` and `x/player/playurl` endpoints
   * between answering normally and answering 412 at random, while the `wbi/`
   * variants keep working in both states. So sign first and keep the plain
   * endpoints as a fallback. The fallback is a separate cooldown bucket (see
   * `bi_schedule`), so a 412 on one endpoint never blocks the other one.
   *
   * A signature error is reported as a normal HTTP 200 payload, so it cannot be
   * caught from a rejected promise: check the code and retry with a fresh key.
   */
  static bi_wbi_get(target_url, params) {
    const request = () =>
      bilibili
        .enc_wbi({ ...params })
        .then((query) =>
          bilibili.bi_get(`${target_url}?${query}`, null, { scheme: 'wbi' })
        );
    return request()
      .then((data) => {
        if (data && BI_WBI_STALE_CODES.indexOf(data.code) !== -1) {
          bilibili.clear_wbi_key();
          return request();
        }
        return data;
      })
      .catch(() => null);
  }

  static bi_view(bvid) {
    return bilibili
      .bi_wbi_get('https://api.bilibili.com/x/web-interface/wbi/view', {
        bvid,
      })
      .then((data) => {
        if (data && data.code === 0) {
          return data;
        }
        return bilibili
          .bi_get(`https://api.bilibili.com/x/web-interface/view?bvid=${bvid}`)
          .then((plain) =>
            plain && plain.code === 0
              ? plain
              : data || plain || { code: 'network' }
          );
      });
  }

  static bi_playurl(bvid, cid) {
    return bilibili
      .bi_wbi_get('https://api.bilibili.com/x/player/wbi/playurl', {
        fnval: '16',
        bvid,
        cid: String(cid),
      })
      .then((data) => {
        if (data && data.code === 0) {
          return data;
        }
        return bilibili
          .bi_get(
            `https://api.bilibili.com/x/player/playurl?fnval=16&bvid=${bvid}&cid=${cid}`
          )
          .then((plain) =>
            plain && plain.code === 0
              ? plain
              : data || plain || { code: 'network' }
          );
      });
  }

  static bi_resolve_video(trackId) {
    const parts = trackId.split('-');
    const bvid = parts[0].slice('bitrack_v_'.length);
    const cidHint = parts.length > 1 ? parts[1] : '';
    return bilibili.bi_view(bvid).then((view) => {
      const viewError = bilibili.bi_reason_of(view);
      if (viewError) {
        return viewError;
      }
      let cid = cidHint;
      if (!cid) {
        const pages = (view.data && view.data.pages) || [];
        if (pages.length === 0) {
          return { reason: 'no_audio', dead: true };
        }
        cid = pages[0].cid;
      }
      return bilibili.bi_playurl(bvid, cid).then((play) => {
        const playError = bilibili.bi_reason_of(play);
        if (playError) {
          return playError;
        }
        const picked = bilibili.bi_pick_audio(play.data && play.data.dash);
        if (!picked) {
          return { reason: 'no_audio', dead: true };
        }
        return bilibili
          .bi_first_playable(picked.urls)
          .then((url) =>
            url
              ? { reason: 'ok', dead: false, url }
              : { reason: 'media', dead: false }
          );
      });
    });
  }

  static bi_resolve_audio(trackId) {
    const song_id = trackId.slice('bitrack_'.length);
    return bilibili
      .bi_get(
        `https://www.bilibili.com/audio/music-service-c/web/url?sid=${song_id}`
      )
      .then((response) => {
        const responseError = bilibili.bi_reason_of(response);
        if (responseError) {
          return responseError;
        }
        const cdns = (response.data && response.data.cdns) || [];
        if (cdns.length === 0) {
          return { reason: 'media', dead: false };
        }
        return bilibili
          .bi_first_playable(cdns)
          .then((url) =>
            url
              ? { reason: 'ok', dead: false, url }
              : { reason: 'media', dead: false }
          );
      });
  }

  static bi_cache_put(trackId, result) {
    BI_URL_CACHE.set(trackId, { at: Date.now(), result });
    if (BI_URL_CACHE.size <= BI_URL_CACHE_MAX) {
      return;
    }
    const now = Date.now();
    BI_URL_CACHE.forEach((value, key) => {
      if (now - value.at >= BI_URL_CACHE_TTL) {
        BI_URL_CACHE.delete(key);
      }
    });
    const overflow = BI_URL_CACHE.size - BI_URL_CACHE_MAX;
    if (overflow <= 0) {
      return;
    }
    // Map keeps insertion order, so the first entries are the oldest ones.
    let dropped = 0;
    BI_URL_CACHE.forEach((value, key) => {
      if (dropped >= overflow) {
        return;
      }
      BI_URL_CACHE.delete(key);
      dropped += 1;
    });
  }

  /**
   * Resolve a bilibili track into a playable audio url.
   * Never rejects, always reports a machine readable reason.
   */
  static bi_resolve(track) {
    const trackId = (track && track.id) || '';
    const cached = BI_URL_CACHE.get(trackId);
    if (cached && Date.now() - cached.at < BI_URL_CACHE_TTL) {
      return Promise.resolve(cached.result);
    }
    return bilibili.bi_resolve_track(trackId).then((result) => {
      if (result.url) {
        bilibili.bi_cache_put(trackId, result);
      }
      return result;
    });
  }

  static bi_resolve_track(trackId) {
    if (trackId.indexOf('bitrack_v_') === 0) {
      return bilibili.bi_resolve_video(trackId);
    }
    if (trackId.indexOf('bitrack_') === 0) {
      return bilibili.bi_resolve_audio(trackId);
    }
    return Promise.resolve({ reason: 'unknown', dead: false });
  }

  static bootstrap_track(track, success, failure) {
    return bilibili.bi_resolve(track).then((result) => {
      const sound = { platform: 'bilibili', reason: result.reason };
      if (result.url) {
        sound.url = result.url;
        success(sound);
      } else {
        failure(sound);
      }
    });
  }

  static probe(track) {
    return bilibili.bi_resolve(track).then((result) => {
      if (result.url) {
        return { status: 'ok', reason: 'ok' };
      }
      return {
        status: result.dead ? 'dead' : 'unavailable',
        reason: result.reason,
      };
    });
  }

  static search(url) {
    return {
      success: (fn) => {
        const keyword = getParameterByName('keywords', url);
        const curpage = getParameterByName('curpage', url);

        const target_url = `https://api.bilibili.com/x/web-interface/search/type?__refresh__=true&_extra=&context=&page=${curpage}&page_size=42&platform=pc&highlight=1&single_column=0&keyword=${encodeURIComponent(
          keyword
        )}&category_id=&search_type=video&dynamic_offset=0&preload=true&com2co=true`;

        bilibili.bi_get(target_url).then((data) => {
          if (!data || !data.data) {
            fn({ result: [], total: 0 });
            return;
          }
          const result = data.data.result.map((song) =>
            this.bi_convert_song2(song)
          );
          const total = data.data.numResults;
          fn({
            result,
            total,
          });
        });
      },
    };
  }

  static lyric() {
    return {
      success: (fn) => {
        fn({
          lyric: '',
        });
      },
    };
  }

  static get_playlist(url) {
    const list_id = getParameterByName('list_id', url).split('_')[0];
    switch (list_id) {
      case 'biplaylist':
        return this.bi_get_playlist(url);
      case 'bialbum':
        return this.bi_album(url);
      case 'biartist':
        return this.bi_artist(url);
      case 'bitrack':
        return this.bi_track(url);
      default:
        return null;
    }
  }

  static get_playlist_filters() {
    return {
      success: (fn) => fn({ recommend: [], all: [] }),
    };
  }

  static get_user() {
    return {
      success: (fn) => fn({ status: 'fail', data: {} }),
    };
  }

  static get_login_url() {
    return `https://www.bilibili.com`;
  }

  static logout() {}

  // return {
  //   show_playlist: bi_show_playlist,
  //   get_playlist_filters,
  //   get_playlist,
  //   parse_url: bi_parse_url,
  //   bootstrap_track: bi_bootstrap_track,
  //   search: bi_search,
  //   lyric: bi_lyric,
  //   get_user: bi_get_user,
  //   get_login_url: bi_get_login_url,
  //   logout: bi_logout,
  // };
}

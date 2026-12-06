/* eslint-disable no-unused-vars */

/**
 * Bilibili audio is served from CDN nodes that are not under bilivideo.com:
 * the play url often 302 redirects to domains such as `zz12.yirujs.com`, and
 * those nodes answer 403 (which the browser surfaces as ERR_BLOCKED_BY_ORB)
 * unless a `Referer: https://www.bilibili.com/` header is present.
 *
 * The static ruleset cannot cover them because the host is unknown, and a
 * static "everything" rule would also rewrite the Referer of unrelated sites
 * in the same browser profile. So the catch all rule is installed at runtime
 * as a session rule and scoped to requests initiated by this extension.
 */

const BILIBILI_REFERER = 'https://www.bilibili.com/';
const BILIBILI_REFERER_RULE_ID = 9001;

// Media/API endpoints of the other music providers: their referer must not be
// replaced by the bilibili one. Netease is the odd one out: its api lives on
// 163.com but the audio files are served from music.126.net.
const NON_BILIBILI_REQUEST_DOMAINS = [
  '163.com',
  '126.net',
  'qq.com',
  'kugou.com',
  'kuwo.cn',
  'migu.cn',
  'taihe.com',
  'dmhmusic.com',
  'xiami.com',
  'github.com',
  'githubusercontent.com',
];

const NetworkRules = {
  buildRefererRule(extensionId) {
    return {
      id: BILIBILI_REFERER_RULE_ID,
      priority: 10,
      action: {
        type: 'modifyHeaders',
        requestHeaders: [
          { header: 'referer', operation: 'set', value: BILIBILI_REFERER },
        ],
      },
      condition: {
        initiatorDomains: [extensionId],
        resourceTypes: ['media', 'xmlhttprequest'],
        excludedRequestDomains: NON_BILIBILI_REQUEST_DOMAINS.slice(),
      },
    };
  },

  /**
   * Install the session rule. Safe to call on every page load: the previous
   * copy is replaced. Returns a promise resolving to a boolean.
   */
  setup() {
    const dnr =
      typeof chrome !== 'undefined' ? chrome.declarativeNetRequest : null;
    const runtime = typeof chrome !== 'undefined' ? chrome.runtime : null;
    if (!dnr || !dnr.updateSessionRules || !runtime || !runtime.id) {
      return Promise.resolve(false);
    }
    const rule = this.buildRefererRule(runtime.id);
    return dnr
      .updateSessionRules({
        removeRuleIds: [BILIBILI_REFERER_RULE_ID],
        addRules: [rule],
      })
      .then(() => true)
      .catch((error) => {
        // A rule that silently fails to install looks exactly like a broken
        // cdn, so leave a trace instead of swallowing the reason.
        // eslint-disable-next-line no-console
        console.warn('listen1: bilibili referer rule not installed', error);
        return false;
      });
  },
};

NetworkRules.setup();

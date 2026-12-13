'use strict';

/*
 * Hermeneus - translation engines.
 *
 * Every engine exposes:
 *   id, label, kind        kind = which marker format the codec uses (google | bing | deepl)
 *   maxChars, maxItems     per HTTP request
 *   sendBatch(wires, from, to, ctx) -> [{ text, lang }]   one reply per wire string
 *   plain(lines, to, ctx)  (optional) marker-free fallback, one translated string per line
 *
 * Errors carry hints for the caller:
 *   err.permanent  retrying cannot help (bad API key, quota used up)
 *   err.fallback   this path is unusable right now, try the engine's plain path instead
 *   err.retryAt    earliest sensible retry time (ms since epoch)
 *   err.status     HTTP status, when there was one
 *
 * Google, Bing and the Google fallback use unofficial endpoints (the ones the vendors' own
 * web widgets use). They have no published quota or stability promise; DeepL is its
 * official API and needs the user's own key.
 */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeError(message, props) {
  return Object.assign(new Error(message), props || {});
}

function httpError(resp, what) {
  const throttled = resp.status === 429 || resp.status === 503;
  return makeError(`${what}: HTTP ${resp.status}`, {
    status: resp.status,
    retryAt: throttled ? Date.now() + 15000 : 0,
  });
}

/** Per-request options: no cookies, no referrer, and a 25 s timeout so a hung connection cannot stall the queue. */
function reqInit(extra) {
  const signal = typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(25000) : undefined;
  return { credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer', signal, ...extra };
}

/* ================================================================== Google */

const GOOGLE_WIDGET_JS =
  'https://translate.googleapis.com/_/translate_http/_/js/k=translate_http.tr.en_US.YusFYy3P_ro.O/am=AAg/d=1/exm=el_conf/ed=1/rs=AN8SPfq1Hb8iJRleQqQc8zhdzXmF9E56eQ/m=el_main';
const GOOGLE_HTML_URL = 'https://translate-pa.googleapis.com/v1/translateHtml';
const GOOGLE_KEY_RE = /['"]x\-goog\-api\-key['"]\s*:\s*['"](\w{39})['"]/i;

const googleKey = { value: null, fetchedAt: 0, failedAt: 0, pending: null };

/** The widget's own public API key, read from the JavaScript Google serves to it. */
async function getGoogleKey(force) {
  const now = Date.now();
  if (!force && googleKey.value && now - googleKey.fetchedAt < 20 * 60000) return googleKey.value;
  if (!force && !googleKey.value && googleKey.failedAt && now - googleKey.failedAt < 5 * 60000) return null;
  if (googleKey.pending) return googleKey.pending;
  googleKey.pending = (async () => {
    try {
      const resp = await fetch(GOOGLE_WIDGET_JS, reqInit());
      const body = resp.ok ? await resp.text() : '';
      const m = GOOGLE_KEY_RE.exec(body);
      if (m) {
        googleKey.value = m[1];
        googleKey.fetchedAt = Date.now();
        googleKey.failedAt = 0;
        return m[1];
      }
    } catch (_) {
      /* fall through */
    }
    googleKey.value = null;
    googleKey.failedAt = Date.now();
    return null;
  })();
  try {
    return await googleKey.pending;
  } finally {
    googleKey.pending = null;
  }
}

const GOOGLE_LANG = { prs: 'fa-AF', 'es-MX': 'es' };
const mapGoogle = (l) => GOOGLE_LANG[l] || l;

/* --- plain (marker-free) fallback: the older translate_a/single endpoint --------------- */

const GTX_LIMITS = { maxChars: 3500, maxLines: 60 };
const GTX_STRATEGIES = [
  { name: 'googleapis-gtx-post', host: 'translate.googleapis.com', client: 'gtx', method: 'POST' },
  { name: 'googleapis-gtx-get', host: 'translate.googleapis.com', client: 'gtx', method: 'GET' },
  { name: 'googleapis-at-post', host: 'translate.googleapis.com', client: 'at', method: 'POST' },
  { name: 'google-gtx-post', host: 'translate.google.com', client: 'gtx', method: 'POST' },
].map((s) => ({ ...s, fails: 0, blockedUntil: 0 }));
let gtxStart = 0;

async function gtxFetch(s, q, tl) {
  const params = new URLSearchParams({ client: s.client, sl: 'auto', tl: mapGoogle(tl), dt: 't', ie: 'UTF-8', oe: 'UTF-8' });
  let url = `https://${s.host}/translate_a/single?${params}`;
  const init = reqInit();
  if (s.method === 'POST') {
    init.method = 'POST';
    init.headers = { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' };
    init.body = 'q=' + encodeURIComponent(q);
  } else {
    const enc = encodeURIComponent(q);
    if (enc.length > 6000) throw makeError('too long for GET', { skip: true });
    url += '&q=' + enc;
  }
  const resp = await fetch(url, init);
  if (!resp.ok) throw httpError(resp, 'Google');
  let data;
  try {
    data = await resp.json();
  } catch (_) {
    throw makeError('Google reply was not JSON');
  }
  if (!Array.isArray(data) || !Array.isArray(data[0])) throw makeError('Unexpected Google reply');
  return data[0].map((seg) => (seg && typeof seg[0] === 'string' ? seg[0] : '')).join('');
}

async function gtxRequest(q, tl) {
  let lastErr = null;
  for (let k = 0; k < GTX_STRATEGIES.length; k++) {
    const s = GTX_STRATEGIES[(gtxStart + k) % GTX_STRATEGIES.length];
    if (s.blockedUntil > Date.now()) continue;
    try {
      const text = await gtxFetch(s, q, tl);
      s.fails = 0;
      gtxStart = GTX_STRATEGIES.indexOf(s);
      return text;
    } catch (e) {
      lastErr = e;
      if (e.skip) continue;
      s.fails++;
      const throttled = e.status === 429 || e.status === 503 || e.status === 403;
      s.blockedUntil = Date.now() + Math.min(300000, (throttled ? 15000 : 2000) * 2 ** (s.fails - 1));
    }
  }
  const err = lastErr || makeError('Google is rate limiting requests');
  err.retryAt = Math.min(...GTX_STRATEGIES.map((s) => s.blockedUntil));
  throw err;
}

/** Translate several single-line strings in one request; bisect if the line count is not preserved. */
async function gtxGroup(lines, tl) {
  const text = await gtxRequest(lines.join('\n'), tl);
  const out = text.replace(/\r/g, '').split('\n');
  if (out.length === lines.length) return out.map((t, i) => t.trim() || lines[i]);
  if (lines.length === 1) return [text.replace(/\s*\n+\s*/g, ' ').trim() || lines[0]];
  const mid = lines.length >> 1;
  return (await gtxGroup(lines.slice(0, mid), tl)).concat(await gtxGroup(lines.slice(mid), tl));
}

async function gtxGroupWithRetry(lines, tl) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await gtxGroup(lines, tl);
    } catch (e) {
      if (attempt >= 3) throw e;
      const wait = e.retryAt ? Math.min(Math.max(e.retryAt - Date.now(), 500), 30000) : 800 * attempt;
      await sleep(wait);
    }
  }
}

/** Split one long text into pieces <= max characters, preferably at sentence ends. */
function splitLong(text, max) {
  // Latin terminators end a sentence only when followed by whitespace (keeps 3.14, URLs and
  // "e.g." intact); CJK terminators end one wherever they appear.
  const sentences = text.split(/(?<=[.!?…])\s+|(?<=[。！？])\s*/u).filter(Boolean);
  const parts = [];
  let cur = '';
  const flush = () => {
    if (cur) parts.push(cur);
    cur = '';
  };
  for (const s of sentences) {
    if (s.length > max) {
      flush();
      for (let i = 0; i < s.length; ) {
        let cut = Math.min(i + max, s.length);
        if (cut < s.length) {
          const sp = s.lastIndexOf(' ', cut);
          if (sp > i) cut = sp + 1;
        }
        parts.push(s.slice(i, cut).trim());
        i = cut;
      }
    } else if (cur && cur.length + s.length + 1 > max) {
      flush();
      cur = s;
    } else {
      cur = cur ? cur + ' ' + s : s;
    }
  }
  flush();
  return parts.filter(Boolean);
}

function chunkLines(list, maxChars, maxLines) {
  const chunks = [];
  let cur = [];
  let chars = 0;
  for (const p of list) {
    if (cur.length && (cur.length >= maxLines || chars + p.length + 1 > maxChars)) {
      chunks.push(cur);
      cur = [];
      chars = 0;
    }
    cur.push(p);
    chars += p.length + 1;
  }
  if (cur.length) chunks.push(cur);
  return chunks;
}

async function googlePlain(lines, to, ctx) {
  const schedule = (ctx && ctx.schedule) || ((job) => job());
  const out = new Array(lines.length);
  const flat = []; // {line index, part index, text}
  const partsOf = lines.map((l, i) => {
    const parts = l.length > GTX_LIMITS.maxChars ? splitLong(l, GTX_LIMITS.maxChars) : [l];
    parts.forEach((p, k) => flat.push({ i, k, text: p }));
    return parts;
  });
  const results = partsOf.map((p) => new Array(p.length));
  const byText = new Map();
  for (const f of flat) {
    if (!byText.has(f.text)) byText.set(f.text, []);
    byText.get(f.text).push(f);
  }
  const unique = [...byText.keys()];
  await Promise.all(
    chunkLines(unique, GTX_LIMITS.maxChars, GTX_LIMITS.maxLines).map((chunk) =>
      schedule(() => gtxGroupWithRetry(chunk, to)).then((tr) => {
        chunk.forEach((t, n) => byText.get(t).forEach((f) => (results[f.i][f.k] = tr[n])));
      })
    )
  );
  const noSpace = /^(ja|zh|th|lo|km|my)(-|$)/i.test(to);
  results.forEach((parts, i) => (out[i] = parts.join(noSpace ? '' : ' ')));
  return out;
}

const google = {
  id: 'google',
  label: 'Google Translate',
  kind: 'google',
  maxChars: 800,
  maxItems: 25,
  async sendBatch(wires, from, to) {
    const key = await getGoogleKey();
    if (!key) throw makeError('Could not obtain the Google widget key', { fallback: true });
    let resp;
    try {
      resp = await fetch(
        GOOGLE_HTML_URL,
        reqInit({
          method: 'POST',
          headers: { 'Content-Type': 'application/json+protobuf', 'X-goog-api-key': key },
          body: JSON.stringify([[wires, mapGoogle(from), mapGoogle(to)], 'te']),
        })
      );
    } catch (e) {
      throw makeError('Network error reaching Google', { fallback: true });
    }
    if (!resp.ok) {
      if (resp.status === 400 || resp.status === 401 || resp.status === 403) {
        googleKey.value = null; // key probably rotated: re-discover soon, meanwhile use the fallback
        googleKey.failedAt = Date.now();
        throw makeError(`Google rejected the request (HTTP ${resp.status})`, { fallback: true, status: resp.status });
      }
      throw httpError(resp, 'Google');
    }
    let data;
    try {
      data = await resp.json();
    } catch (_) {
      throw makeError('Google reply was not JSON', { fallback: true });
    }
    if (!Array.isArray(data) || !Array.isArray(data[0]) || data[0].length !== wires.length) {
      throw makeError('Unexpected Google reply shape', { fallback: true });
    }
    return data[0].map((text, i) => ({ text: String(text), lang: (Array.isArray(data[1]) && data[1][i]) || null }));
  },
  plain: googlePlain,
};

/* ==================================================================== Bing */

const BING_URL = 'https://edge.microsoft.com/translate/translatetext?isEnterpriseClient=false';
const BING_LANG = {
  auto: '',
  'zh-CN': 'zh-Hans',
  'zh-TW': 'zh-Hant',
  tl: 'fil',
  hmn: 'mww',
  ku: 'kmr',
  ckb: 'ku',
  mn: 'mn-Cyrl',
  no: 'nb',
  lg: 'lug',
  sr: 'sr-Cyrl',
  'mni-Mtei': 'mni',
};
const mapBing = (l) => (l in BING_LANG ? BING_LANG[l] : l);

const bing = {
  id: 'bing',
  label: 'Microsoft Bing (Edge)',
  kind: 'bing',
  maxChars: 1000,
  maxItems: 25,
  async sendBatch(wires, from, to) {
    const f = mapBing(from);
    const url = `${BING_URL}${f ? '&from=' + encodeURIComponent(f) : ''}&to=${encodeURIComponent(mapBing(to))}`;
    const resp = await fetch(
      url,
      reqInit({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(wires) })
    );
    if (!resp.ok) throw httpError(resp, 'Bing');
    let data;
    try {
      data = await resp.json();
    } catch (_) {
      throw makeError('Bing reply was not JSON');
    }
    if (!Array.isArray(data) || data.length !== wires.length) throw makeError('Unexpected Bing reply shape');
    return data.map((r) => {
      const t = r && r.translations && r.translations[0];
      if (!t || typeof t.text !== 'string') throw makeError('Unexpected Bing reply shape');
      return { text: t.text, lang: (r.detectedLanguage && r.detectedLanguage.language) || null };
    });
  },
};

/* =================================================================== DeepL */

const DEEPL_LANG = { en: 'EN-US', 'es-MX': 'ES-419', no: 'NB', pt: 'PT-BR', 'zh-CN': 'ZH-HANS', 'zh-TW': 'ZH-HANT' };
const mapDeepl = (l) => DEEPL_LANG[l] || l.toUpperCase();

const deepl = {
  id: 'deepl',
  label: 'DeepL (your API key)',
  kind: 'deepl',
  maxChars: 4000,
  maxItems: 40,
  async sendBatch(wires, from, to, ctx) {
    const key = ((ctx && ctx.settings && ctx.settings.deeplKey) || '').trim();
    if (!key) throw makeError('Add your DeepL API key in the extension options.', { permanent: true });
    const host = key.endsWith(':fx') ? 'api-free.deepl.com' : 'api.deepl.com';
    const params = new URLSearchParams();
    wires.forEach((w) => params.append('text', w));
    params.append('target_lang', mapDeepl(to));
    params.append('tag_handling', 'xml');
    params.append('non_splitting_tags', 'x');
    const resp = await fetch(
      `https://${host}/v2/translate`,
      reqInit({
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: 'DeepL-Auth-Key ' + key },
        body: params.toString(),
      })
    );
    if (resp.status === 403) throw makeError('DeepL rejected the API key.', { permanent: true, status: 403 });
    if (resp.status === 456) throw makeError('DeepL character quota exceeded.', { permanent: true, status: 456 });
    if (!resp.ok) throw httpError(resp, 'DeepL');
    let data;
    try {
      data = await resp.json();
    } catch (_) {
      throw makeError('DeepL reply was not JSON');
    }
    if (!data || !Array.isArray(data.translations) || data.translations.length !== wires.length) {
      throw makeError('Unexpected DeepL reply shape');
    }
    return data.translations.map((t) => ({
      text: String(t.text),
      lang: t.detected_source_language ? String(t.detected_source_language).toLowerCase() : null,
    }));
  },
};

const ENGINES = { google, bing, deepl };

if (typeof module !== 'undefined') {
  module.exports = { ENGINES, google, bing, deepl, splitLong, chunkLines, GTX_STRATEGIES, GTX_LIMITS, googleKey, getGoogleKey, sleep, makeError };
}

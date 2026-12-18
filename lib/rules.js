'use strict';

/* Hermeneus - pure helpers: site and language rules, custom dictionary. Used by background, popup and options. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.HRules = api;
})(typeof self !== 'undefined' ? self : this, function () {
  // Engines disagree on a few legacy codes; fold them so lists and comparisons line up.
  const ALIASES = { iw: 'he', jw: 'jv', in: 'id', ji: 'yi', nb: 'no', nn: 'no' };
  const base = (l) => {
    const b = String(l || '').split('-')[0].toLowerCase();
    return ALIASES[b] || b;
  };

  /** The most specific entry of a host list or map that covers `host` (the host itself or a parent domain). */
  function matchHost(listOrMap, host) {
    if (!host) return null;
    const keys = Array.isArray(listOrMap) ? listOrMap : Object.keys(listOrMap || {});
    const h = host.toLowerCase();
    let best = null;
    for (const k of keys) {
      const key = String(k).toLowerCase();
      if ((h === key || h.endsWith('.' + key)) && (!best || key.length > best.length)) best = key;
    }
    return best;
  }

  /**
   * What should happen when a page finishes loading?
   *   translate - start right away, ask - show the "translate this page?" bar, none - leave it alone.
   */
  function decide({ settings, host, lang, target }) {
    // Site rules come first. An "always" site is translated whatever language the page is
    // detected as: a site such as YouTube mixes languages, so one guess for the page means little.
    if (matchHost(settings.neverSites, host)) return { action: 'none' };
    const always = matchHost(settings.alwaysSites, host);
    if (always) return { action: 'translate', target: settings.alwaysSites[always] || target };
    if (!lang || lang === 'und') return { action: 'none' };
    if (base(lang) === base(target)) return { action: 'none' };
    const never = (settings.neverLangs || []).map(base);
    if (never.includes(base(lang))) return { action: 'none' };
    const alw = (settings.alwaysLangs || []).map(base);
    if (alw.includes(base(lang))) return { action: 'translate', target };
    return { action: settings.pagePrompt ? 'ask' : 'none', target };
  }

  /** "from => to" per line (also "from = to" and "from -> to"); blank lines and # comments ignored. */
  function parseDictionary(text) {
    const pairs = [];
    for (const raw of String(text || '').split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const m = line.match(/^(.+?)\s*(?:=>|->|=)\s*(.*)$/);
      if (m && m[1].trim()) pairs.push([m[1].trim(), m[2].trim()]);
    }
    return pairs.sort((a, b) => b[0].length - a[0].length);
  }

  const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  /** Build one function that rewrites a translated string; null when there is nothing to do. */
  function dictionaryApplier(text) {
    const pairs = parseDictionary(text);
    if (!pairs.length) return null;
    const map = new Map(pairs.map(([a, b]) => [a.toLowerCase(), b]));
    // Whole words for word-like entries (so "art" does not hit "party"), plain substring otherwise.
    const alt = pairs
      .map(([a]) => (/^[\p{L}\p{N}_]/u.test(a) && /[\p{L}\p{N}_]$/u.test(a) ? `(?<![\\p{L}\\p{N}_])${escRe(a)}(?![\\p{L}\\p{N}_])` : escRe(a)))
      .join('|');
    const re = new RegExp(alt, 'giu');
    return (str) => str.replace(re, (m) => (map.has(m.toLowerCase()) ? map.get(m.toLowerCase()) : m));
  }

  /**
   * Which source languages are translated inside a page. A site entry replaces the global one:
   *   mode 'off'     translate everything,
   *   mode 'exclude' leave text in these languages alone,
   *   mode 'only'    translate text in these languages and leave the rest.
   * Returns null when nothing is filtered.
   */
  function filterFor(settings, host) {
    const f = (settings && settings.langFilter) || {};
    let pick = { mode: f.mode || 'off', langs: f.langs || [] };
    const hit = matchHost(f.sites || {}, host);
    if (hit) pick = { mode: f.sites[hit].mode || 'off', langs: f.sites[hit].langs || [] };
    if (pick.mode !== 'exclude' && pick.mode !== 'only') return null;
    if (pick.mode === 'only' && !pick.langs.length) return null; // an empty "only" list would block everything
    return { mode: pick.mode, langs: pick.langs.map(base) };
  }

  /** May text detected as `lang` be translated under this filter? Unknown language: yes. */
  function allowed(filter, lang) {
    if (!filter || !lang) return true;
    const l = base(lang);
    if (!l || l === 'und') return true;
    return filter.mode === 'exclude' ? !filter.langs.includes(l) : filter.langs.includes(l);
  }

  function addUnique(list, value) {
    const out = (list || []).slice();
    if (!out.includes(value)) out.push(value);
    return out;
  }

  return { base, matchHost, filterFor, allowed, decide, parseDictionary, dictionaryApplier, addUnique };
});

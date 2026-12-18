'use strict';

/*
 * Hermeneus - background page: owns the translator, the cache, per-tab state and routing.
 * Page content scripts and the popup talk to it through runtime messages.
 */

const _deps =
  typeof require === 'function'
    ? {
        createScheduler: require('./scheduler.js').createScheduler,
        createCache: require('./cache.js').createCache,
        createTranslator: require('./translator.js').createTranslator,
        engines: require('./engines.js'),
        codec: require('../lib/textcodec.js'),
        settingsLib: require('../lib/settings.js'),
        rules: require('../lib/rules.js'),
      }
    : {
        createScheduler,
        createCache,
        createTranslator,
        engines: { ENGINES, splitLong, googleKey },
        codec: HCodec,
        settingsLib: HSettings,
        rules: HRules,
      };

const scheduler = _deps.createScheduler({ concurrent: 3, gapMs: 80 });
const cache = _deps.createCache({ storage: browser.storage.local, key: 'cache' });
const getSettings = () => _deps.settingsLib.load(browser.storage.local);
/** Local language detection (Firefox's built-in detector, no network). Null unless it is confident. */
async function detectLocal(text) {
  if (!browser.i18n || !browser.i18n.detectLanguage) return null;
  const r = await browser.i18n.detectLanguage(text);
  const top = r && r.isReliable && r.languages && r.languages[0];
  return top && top.percentage >= 80 ? top.language : null;
}

const translator = _deps.createTranslator({
  detect: detectLocal,
  baseLang: _deps.rules.base,
  allowed: _deps.rules.allowed,
  engines: _deps.engines.ENGINES,
  scheduler,
  cache,
  getSettings,
  codec: _deps.codec,
  splitLong: _deps.engines.splitLong,
});

/* Why blocks were or were not marked (only filled while "debugMarks" is on). */
const markLog = [];

/* ------------------------------------------------------ settings (cached) */

// A synchronous copy for decisions that must not wait (e.g. navigation events).
let settingsNow = { ..._deps.settingsLib.DEFAULTS };
let dictionaryFn = null;
const adopt = (s) => {
  settingsNow = s;
  dictionaryFn = _deps.rules.dictionaryApplier(s.dictionary);
  cache.setPersist(s.diskCache !== false);
};
const ready = (async () => {
  // Older builds kept "always translate" sites under their own storage key.
  const old = await browser.storage.local.get('autoSites');
  let s = await getSettings();
  if (old && old.autoSites && Object.keys(old.autoSites).length) {
    s = await _deps.settingsLib.save(browser.storage.local, { alwaysSites: { ...old.autoSites, ...s.alwaysSites } });
    await browser.storage.local.remove('autoSites');
  }
  adopt(s);
})();
browser.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.settings && changes.settings.newValue) {
    adopt({ ..._deps.settingsLib.DEFAULTS, ...changes.settings.newValue });
  }
});

/** Apply the user's dictionary to translated text (cache keeps the engine's own wording). */
function personalise(results) {
  if (!dictionaryFn || !Array.isArray(results)) return results;
  return results.map((unit) => (Array.isArray(unit) ? unit.map((t) => (typeof t === 'string' ? dictionaryFn(t) : t)) : unit));
}

/* -------------------------------------------------------------- tab state */

const tabState = new Map(); // tabId -> { active, target, host }

function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch (_) {
    return '';
  }
}

async function setBadge(tabId, active) {
  try {
    await browser.browserAction.setBadgeText({ tabId, text: active ? '✓' : '' });
    if (active) await browser.browserAction.setBadgeBackgroundColor({ tabId, color: '#2f6fed' });
  } catch (_) {
    /* tab gone */
  }
}

async function setTab(tabId, active, target) {
  if (active) {
    const entry = { active: true, target, host: (tabState.get(tabId) || {}).host || '' };
    tabState.set(tabId, entry);
    if (!entry.host && browser.tabs.get) {
      browser.tabs
        .get(tabId)
        .then((t) => {
          if (tabState.get(tabId) === entry) entry.host = hostOf(t.url);
        })
        .catch(() => {});
    }
  } else {
    tabState.delete(tabId);
  }
  setBadge(tabId, active);
  // No frameId: reaches the top frame and every iframe in the tab.
  await browser.tabs.sendMessage(tabId, { type: 'sync', active: !!active, target }).catch(() => {});
  return true;
}

async function getState(tabId, url) {
  await ready;
  const st = tabId != null && tabState.get(tabId);
  if (st) return { active: true, target: st.target };
  const host = hostOf(url);
  const hit = _deps.rules.matchHost(settingsNow.alwaysSites, host);
  if (hit) return { active: false, auto: true, target: settingsNow.alwaysSites[hit] || _deps.settingsLib.target(settingsNow) };
  return { active: false };
}

/** Page finished loading in another language? Apply the rules; the page asks once per load. */
async function decidePage(tabId, url) {
  await ready;
  const lang = tabId == null ? 'und' : await browser.tabs.detectLanguage(tabId).catch(() => 'und');
  const target = _deps.settingsLib.target(settingsNow);
  const d = _deps.rules.decide({ settings: settingsNow, host: hostOf(url), lang, target });
  if (d.action === 'translate') await setTab(tabId, true, d.target);
  return { ...d, lang, target };
}

browser.webNavigation.onCommitted.addListener((d) => {
  if (d.frameId !== 0) return;
  const prev = tabState.get(d.tabId);
  const keep =
    prev &&
    prev.active &&
    settingsNow.followLinks &&
    (d.transitionType === 'link' || d.transitionType === 'form_submit') &&
    prev.host &&
    hostOf(d.url) === prev.host;
  if (keep) {
    setBadge(d.tabId, true);
  } else {
    tabState.delete(d.tabId);
    setBadge(d.tabId, false);
  }
});
browser.tabs.onRemoved.addListener((id) => tabState.delete(id));

/* ------------------------------------------------------------------ rules */

async function changeRule({ kind, host, lang, enabled, target }) {
  const R = _deps.rules;
  const s = await getSettings();
  const patch = {};
  const without = (list, v) => (list || []).filter((x) => x !== v);
  if (kind === 'neverSite' && host) {
    patch.neverSites = enabled ? R.addUnique(s.neverSites, host) : without(s.neverSites, host);
    if (enabled && s.alwaysSites[host]) patch.alwaysSites = Object.fromEntries(Object.entries(s.alwaysSites).filter(([h]) => h !== host));
  } else if (kind === 'alwaysSite' && host) {
    const sites = { ...s.alwaysSites };
    if (enabled) sites[host] = target || '';
    else delete sites[host];
    patch.alwaysSites = sites;
    if (enabled) patch.neverSites = without(s.neverSites, host);
  } else if (kind === 'neverLang' && lang) {
    const l = R.base(lang);
    patch.neverLangs = enabled ? R.addUnique(s.neverLangs, l) : without(s.neverLangs, l);
    if (enabled) patch.alwaysLangs = without(s.alwaysLangs, l);
  } else if (kind === 'alwaysLang' && lang) {
    const l = R.base(lang);
    patch.alwaysLangs = enabled ? R.addUnique(s.alwaysLangs, l) : without(s.alwaysLangs, l);
    if (enabled) patch.neverLangs = without(s.neverLangs, l);
  } else {
    return false;
  }
  adopt(await _deps.settingsLib.save(browser.storage.local, patch));
  return true;
}

/* --------------------------------------------------------------- messages */

browser.runtime.onMessage.addListener((msg, sender) => {
  if (!msg) return undefined;
  // The popup has no sender.tab, so it passes tabId explicitly.
  const tabId = msg.tabId != null ? msg.tabId : sender && sender.tab ? sender.tab.id : null;
  const tabUrl = msg.url || (sender && sender.tab && sender.tab.url) || '';
  switch (msg.type) {
    case 'translate':
      return ready
        .then(getSettings)
        .then((s) =>
          translator.translateUnits({
            units: msg.units,
            from: msg.from || 'auto',
            to: msg.to,
            engine: msg.engine || s.engine,
            // The language filter is for pages being translated, not for text the user picked on purpose.
            filter: msg.page ? _deps.rules.filterFor(settingsNow, hostOf((sender && sender.url) || tabUrl)) : null,
          })
        )
        .then((r) => ({ ...r, results: personalise(r.results) }));
    case 'detectLanguage':
      return tabId == null ? Promise.resolve('und') : browser.tabs.detectLanguage(tabId).catch(() => 'und');
    case 'decide':
      return decidePage(tabId, tabUrl);
    case 'rule':
      return changeRule(msg);
    case 'setTabState':
      return tabId == null ? Promise.resolve(false) : setTab(tabId, !!msg.active, msg.target);
    case 'getTabState':
      return getState(tabId, tabUrl);
    case 'getAuto':
      return ready.then(() => ({ enabled: !!_deps.rules.matchHost(settingsNow.alwaysSites, msg.host) }));
    case 'setAuto':
      return changeRule({ kind: 'alwaysSite', host: msg.host, enabled: !!msg.enabled, target: msg.target });
    case 'markLog':
      markLog.push({ at: Date.now(), ...msg.entry });
      if (markLog.length > 40) markLog.shift();
      return Promise.resolve(true);
    case 'diagnostics':
      return getSettings().then((st) => ({
        ...translator.diagnostics(),
        marks: markLog.slice().reverse(),
        engine: st.engine,
        googleKey: !!(_deps.engines.googleKey && _deps.engines.googleKey.value),
      }));
    case 'cacheInfo':
      return cache.ready.then(() => ({ entries: cache.size, bytes: cache.bytes() }));
    case 'clearCache':
      return cache.clear().then(() => true);
    default:
      return undefined;
  }
});

/* ------------------------------------------- hotkeys and the context menu */

async function currentTab() {
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  return tab || null;
}

async function toggleTab(tab, target) {
  const st = tabState.get(tab.id);
  const want = target || _deps.settingsLib.target(settingsNow);
  if (st && st.active && (!target || st.target === target)) return setTab(tab.id, false);
  return setTab(tab.id, true, want);
}

async function swapEngine(tab) {
  const s = await getSettings();
  const order = ['google', 'bing'].concat(s.deeplKey ? ['deepl'] : []);
  const next = order[(order.indexOf(s.engine) + 1) % order.length];
  adopt(await _deps.settingsLib.save(browser.storage.local, { engine: next }));
  const st = tabState.get(tab.id);
  if (st && st.active) {
    await setTab(tab.id, false);
    await setTab(tab.id, true, st.target);
  }
  const letter = { google: 'G', bing: 'B', deepl: 'D' }[next];
  try {
    await browser.browserAction.setBadgeText({ tabId: tab.id, text: letter });
    await browser.browserAction.setBadgeBackgroundColor({ tabId: tab.id, color: '#555' });
    setTimeout(() => setBadge(tab.id, !!tabState.get(tab.id)), 1500);
  } catch (_) {
    /* tab gone */
  }
}

if (browser.commands && browser.commands.onCommand) {
  browser.commands.onCommand.addListener(async (name) => {
    await ready;
    const tab = await currentTab();
    if (!tab) return;
    if (name === 'toggle-translation') return toggleTab(tab);
    if (name === 'translate-selection') return browser.tabs.sendMessage(tab.id, { type: 'translateSelection' }).catch(() => {});
    if (name === 'swap-engine') return swapEngine(tab);
    const fav = /^translate-favorite-(\d)$/.exec(name);
    if (fav) {
      const code = (settingsNow.favorites || [])[Number(fav[1]) - 1];
      if (code) return toggleTab(tab, code);
    }
    return undefined;
  });
}

if (browser.menus || browser.contextMenus) {
  const menus = browser.menus || browser.contextMenus;
  menus.create({ id: 'h-selection', title: 'Translate selection', contexts: ['selection'] });
  menus.create({ id: 'h-page', title: 'Translate page / show original', contexts: ['page', 'frame'] });
  menus.onClicked.addListener(async (info, tab) => {
    if (!tab) return;
    if (info.menuItemId === 'h-selection') {
      browser.tabs.sendMessage(tab.id, { type: 'translateSelection', text: info.selectionText }, { frameId: info.frameId || 0 }).catch(() => {});
    } else if (info.menuItemId === 'h-page') {
      await ready;
      toggleTab(tab);
    }
  });
}

if (typeof module !== 'undefined') module.exports = { translator, tabState, cache };

'use strict';

/* Hermeneus - settings shared by the background page, popup and options page. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.HSettings = api;
})(typeof self !== 'undefined' ? self : this, function () {
  const DEFAULTS = {
    engine: 'google', // google | bing | deepl
    deeplKey: '',
    targetLanguage: '', // '' means the browser's own language
    diskCache: true,
    favorites: [], // up to three target languages for the favourite-language hotkeys
    alwaysSites: {}, // host -> target language
    neverSites: [], // hosts
    alwaysLangs: [], // translate pages written in these languages
    neverLangs: [], // never offer to translate these
    pagePrompt: true, // show the "translate this page?" bar on pages in another language
    followLinks: true, // keep translating when a link on the same site is clicked
    selection: 'icon', // off | icon (small button next to a selection) | auto (translate at once)
    hoverKey: 'Control', // off | Control | Alt | Shift: hold while pointing at text to translate it
    originalKey: 'Shift', // off | Control | Alt | Shift: hold while pointing at translated text to see the original
    langFilter: { mode: 'off', langs: [], sites: {} }, // which source languages are translated inside a page (see rules.filterFor)
    youtube: { enabled: true, markTitlesOnly: true, keepChannelNames: true, extraSkipSelectors: '' }, // YouTube-specific behaviour, switchable as a whole or per item
    debugMarks: false, // record why blocks were or were not marked (shown under Diagnostics)
    sourceBadge: 'youtube', // off | youtube | all: mark translated blocks with the language they came from
    dictionary: '', // lines of "word => replacement", applied to the translated text
  };

  /** The browser's language as one of our language codes. */
  function browserLanguage(nav) {
    const nl = (nav && nav.language) || (typeof navigator !== 'undefined' && navigator.language) || 'en';
    if (/^zh/i.test(nl)) return /TW|HK|Hant/i.test(nl) ? 'zh-TW' : 'zh-CN';
    return nl.split('-')[0].toLowerCase();
  }

  async function load(storage) {
    const r = await storage.get('settings');
    return { ...DEFAULTS, ...((r && r.settings) || {}) };
  }

  async function save(storage, patch) {
    const next = { ...(await load(storage)), ...patch };
    await storage.set({ settings: next });
    return next;
  }

  function target(settings, nav) {
    return settings.targetLanguage || browserLanguage(nav);
  }

  return { DEFAULTS, load, save, browserLanguage, target };
});

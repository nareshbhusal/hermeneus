'use strict';

/*
 * Hermeneus - YouTube-specific behaviour, every part of it switchable in the options:
 *   youtube.enabled           master switch for everything in this file and the YouTube defaults of the mark
 *   youtube.keepChannelNames  leave channel names (video cards, watch page, comments) untranslated
 *   youtube.extraSkipSelectors  more CSS selectors to leave alone, one per line or comma separated
 * The selectors are best-effort: YouTube changes its markup, and the extra list is there so a layout we
 * do not know can be fixed from the options page without a new version.
 */
(() => {
  const HC = (window.HC = window.HC || {});
  if (HC.youtube) return;
  const HOST = /(^|\.)(youtube\.com|youtube-nocookie\.com)$/i;

  const CHANNEL_SELECTORS = [
    'ytd-channel-name',
    '#channel-name',
    '#owner-name',
    'a[href^="/@"]',
    'a[href^="/channel/"]',
    'a[href^="/c/"]',
    'a[href^="/user/"]',
    'a[href*="youtube.com/@"]',
    'a[href*="youtube.com/channel/"]',
  ];

  /** The selector that should currently be left alone ('' on other sites or when switched off). */
  function skipSelector(settings, hostname) {
    const yt = { enabled: true, keepChannelNames: true, extraSkipSelectors: '', ...((settings && settings.youtube) || {}) };
    if (!HOST.test(hostname || '') || !yt.enabled) return '';
    const parts = [];
    if (yt.keepChannelNames) parts.push(...CHANNEL_SELECTORS);
    for (const line of String(yt.extraSkipSelectors || '').split(/\r?\n/)) {
      const sel = line.trim();
      if (sel && !sel.startsWith('#!')) parts.push(sel);
    }
    return parts.join(', ');
  }

  let applied = null;

  /** Push the current setting into the page translator. Returns true when it changed. */
  function apply() {
    if (!HOST.test(location.hostname)) return false; // other sites keep whatever the page translator has
    const sel = skipSelector(HC.settings, location.hostname);
    if (sel === applied) return false;
    applied = sel;
    HC.page.setSkipSelector(sel);
    return true;
  }

  browser.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes.settings) return;
    // HC.settings is already updated by content/ui.js, whose listener was registered first.
    if (apply() && HC.page.active) {
      const target = HC.page.target;
      HC.page.stop();
      HC.page.start(target);
    }
  });

  HC.youtube = { apply, skipSelector, CHANNEL_SELECTORS };
})();

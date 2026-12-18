'use strict';

/* Hermeneus - content script entry: routes messages and decides what to do when a page loads. */
(() => {
  const HC = (window.HC = window.HC || {});
  if (HC.booted) return;
  HC.booted = true;

  // Settings must be loaded first: site-specific rules (e.g. YouTube's channel names) change what is translated.
  const startPage = (target) =>
    (HC.settingsReady || Promise.resolve()).then(() => {
      if (HC.youtube) HC.youtube.apply();
      HC.page.start(target);
    });

  browser.runtime.onMessage.addListener((msg) => {
    if (!msg) return undefined;
    if (msg.type === 'sync') {
      if (msg.active) {
        if (HC.infobar) HC.infobar.close();
        startPage(msg.target);
      } else {
        HC.page.stop();
      }
      return undefined;
    }
    if (msg.type === 'status') return Promise.resolve(HC.page.status());
    return undefined;
  });

  browser.runtime
    .sendMessage({ type: 'getTabState' })
    .then(async (st) => {
      if (!st) return;
      if (st.active) {
        startPage(st.target);
      } else if (window === window.top) {
        // Not translating yet: apply the user's site and language rules (may start translating, or ask).
        const d = await browser.runtime.sendMessage({ type: 'decide' });
        if (d && d.action === 'ask' && HC.infobar) HC.infobar.show({ lang: d.lang, target: d.target });
      }
    })
    .catch(() => {});
})();

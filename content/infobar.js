'use strict';

/* Hermeneus - the "Translate this page?" card, shown once when a page is in another language and no rule decides. */
(() => {
  const HC = (window.HC = window.HC || {});
  if (HC.infobar) return;
  const ui = HC.ui;
  let card = null;

  function close() {
    if (card) card.remove();
    card = null;
  }

  function show({ lang, target }) {
    close();
    const root = ui.ensureHost();
    const from = HC.languageName(lang);
    const to = HC.languageName(target);
    const host = location.hostname;
    const send = (m) => browser.runtime.sendMessage(m).catch(() => {});

    card = ui.el('div', 'h-pos h-card');
    card.appendChild(ui.el('p', '', `This page looks like ${from}. Translate it to ${to}?`));
    const actions = ui.el('div', 'h-actions');
    actions.appendChild(
      ui.button('Translate', 'h-primary', async () => {
        close();
        await send({ type: 'setTabState', active: true, target });
      })
    );
    actions.appendChild(ui.button('Not now', '', close));

    const more = ui.el('select');
    const opts = [
      ['', 'More…'],
      ['alwaysLang', `Always translate ${from}`],
      ['neverLang', `Never translate ${from}`],
      ['alwaysSite', `Always translate ${host}`],
      ['neverSite', `Never translate ${host}`],
    ];
    for (const [v, label] of opts) {
      const o = ui.el('option', '', label);
      o.value = v;
      more.appendChild(o);
    }
    more.addEventListener('change', async () => {
      const kind = more.value;
      if (!kind) return;
      await send({ type: 'rule', kind, host, lang, enabled: true, target });
      close();
      if (kind === 'alwaysLang' || kind === 'alwaysSite') await send({ type: 'setTabState', active: true, target });
    });
    actions.appendChild(more);
    card.appendChild(actions);
    root.appendChild(card);
  }

  HC.infobar = { show, close };
})();

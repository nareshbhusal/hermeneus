'use strict';

const $ = (id) => document.getElementById(id);
let tab = null;
let host = '';
let active = false;
let settings = null;

function render() {
  $('toggle').textContent = active ? 'Show original' : 'Translate page';
}

async function refreshStatus() {
  try {
    const s = await browser.tabs.sendMessage(tab.id, { type: 'status' }, { frameId: 0 });
    if (!s || !s.active) {
      $('status').textContent = '';
      return;
    }
    let text = `${s.translated} translated` + (s.pending ? `, ${s.pending} pending` : '');
    if (s.failed) text += `, ${s.failed} failed`;
    if (s.lastError) text += ` (${s.lastError})`;
    $('status').textContent = text;
  } catch (_) {
    $('status').textContent = 'Cannot run on this page.';
    $('toggle').disabled = true;
  }
}

function renderFavorites() {
  const box = $('favs');
  box.textContent = '';
  for (const code of settings.favorites || []) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = (HLanguages.LANGUAGES.find(([c]) => c === code) || [code, code])[1].replace(/\s*\(.*\)$/, '');
    b.title = 'Translate this page to ' + code;
    b.addEventListener('click', async () => {
      $('lang').value = code;
      active = true;
      await send({ type: 'setTabState', active: true, target: code });
      render();
      refreshStatus();
    });
    box.appendChild(b);
  }
}

const send = (m) => browser.runtime.sendMessage({ tabId: tab.id, url: tab.url, ...m });

async function init() {
  for (const [code, name] of HLanguages.LANGUAGES) {
    const o = document.createElement('option');
    o.value = code;
    o.textContent = name;
    $('lang').appendChild(o);
  }
  [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  try {
    host = new URL(tab.url).hostname;
  } catch (_) {
    host = '';
  }
  $('host').textContent = host;
  $('host2').textContent = host;
  $('auto').disabled = !host;
  $('never').disabled = !host;

  settings = await HSettings.load(browser.storage.local);
  const [state, autoRes] = await Promise.all([send({ type: 'getTabState' }), send({ type: 'getAuto', host })]);
  active = !!(state && state.active);
  $('lang').value = (state && state.target) || HSettings.target(settings);
  if (!$('lang').value) $('lang').value = 'en';
  $('engine').value = settings.engine;
  $('auto').checked = !!(autoRes && autoRes.enabled);
  $('never').checked = !!HRules.matchHost(settings.neverSites, host);
  renderFavorites();
  render();
  refreshStatus();
  setInterval(refreshStatus, 800);
}

$('toggle').addEventListener('click', async () => {
  active = !active;
  await send({ type: 'setTabState', active, target: $('lang').value });
  render();
  refreshStatus();
});

$('lang').addEventListener('change', async () => {
  const target = $('lang').value;
  settings = await HSettings.save(browser.storage.local, { targetLanguage: target });
  if (active) await send({ type: 'setTabState', active: true, target });
  if ($('auto').checked) await send({ type: 'setAuto', host, enabled: true, target });
});

$('engine').addEventListener('change', async () => {
  settings = await HSettings.save(browser.storage.local, { engine: $('engine').value });
  // Re-translate the page with the new engine.
  if (active) {
    await send({ type: 'setTabState', active: false, target: $('lang').value });
    await send({ type: 'setTabState', active: true, target: $('lang').value });
  }
});

$('auto').addEventListener('change', async () => {
  await send({ type: 'setAuto', host, enabled: $('auto').checked, target: $('lang').value });
  if ($('auto').checked) $('never').checked = false;
});
$('never').addEventListener('change', async () => {
  await send({ type: 'rule', kind: 'neverSite', host, enabled: $('never').checked });
  if ($('never').checked) $('auto').checked = false;
});
$('options').addEventListener('click', () => {
  browser.runtime.openOptionsPage();
  window.close();
});

init();

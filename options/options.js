'use strict';

const $ = (id) => document.getElementById(id);
let saveTimer = 0;
let settings = { ...HSettings.DEFAULTS };

function flashSaved(text) {
  $('saved').textContent = text || 'Saved';
  $('saved').classList.add('show');
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => $('saved').classList.remove('show'), 1200);
}

async function persist(patch) {
  settings = await HSettings.save(browser.storage.local, patch);
  flashSaved();
}

/* ------------------------------------------------------------------ misc */

async function refreshCache() {
  const info = await browser.runtime.sendMessage({ type: 'cacheInfo' });
  if (!info) return;
  const kb = Math.round(info.bytes / 1024);
  $('cacheInfo').textContent = `${info.entries.toLocaleString()} translations cached (about ${kb.toLocaleString()} KB).`;
}

async function refreshDiag() {
  const d = await browser.runtime.sendMessage({ type: 'diagnostics' });
  if (!d) return;
  const lines = [
    `engine:               ${d.engine}`,
    `Google widget key:    ${d.googleKey ? 'found' : 'not found (the plain fallback is used)'}`,
    `last path used:       ${d.lastPath || '-'}`,
    `requests answered:    ${d.batches}`,
    `  with intact markers ${d.markerBatches}`,
    `marker failures:      ${d.parseFailures}  (blocks retried piece by piece: ${d.singleRetries})`,
    `plain fallbacks:      ${d.plainFallbacks}`,
    `skipped (already in your language): ${d.skippedSameLanguage}`,
    `skipped by your language filter: ${d.skippedByFilter}`,
    `last error:           ${d.lastError || '-'}`,
  ];
  if (d.marks && d.marks.length) {
    lines.push('', 'recent mark decisions (newest first):');
    for (const m of d.marks) lines.push(`- ${m.host} [${m.from}${m.sure ? ', confirmed' : ''}, ${m.letters} letters] ${m.decision}\n    "${m.orig}" -> "${m.out}"`);
  }
  $('diag').textContent = lines.join('\n');
}

function fillLanguages(select, { blank } = {}) {
  select.textContent = '';
  if (blank) {
    const o = document.createElement('option');
    o.value = '';
    o.textContent = blank;
    select.appendChild(o);
  }
  for (const [code, name] of HLanguages.LANGUAGES) {
    const o = document.createElement('option');
    o.value = code;
    o.textContent = name;
    select.appendChild(o);
  }
}

/* ----------------------------------------------------------------- rules */

const LIST_KINDS = {
  alwaysSites: { map: true },
  neverSites: {},
  alwaysLangs: { lang: true },
  neverLangs: { lang: true },
};

function itemsOf(kind) {
  const v = settings[kind];
  return LIST_KINDS[kind].map ? Object.keys(v || {}) : v || [];
}

function renderList(kind) {
  const ul = $(kind);
  ul.textContent = '';
  const items = itemsOf(kind);
  if (!items.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = 'none';
    ul.appendChild(li);
    return;
  }
  for (const item of items) {
    const li = document.createElement('li');
    const label = document.createElement('span');
    label.textContent = LIST_KINDS[kind].lang
      ? `${(HLanguages.LANGUAGES.find(([c]) => HRules.base(c) === item) || [item, item])[1]} (${item})`
      : item + (LIST_KINDS[kind].map && settings.alwaysSites[item] ? ` → ${settings.alwaysSites[item]}` : '');
    const rm = document.createElement('button');
    rm.type = 'button';
    rm.textContent = 'Remove';
    rm.addEventListener('click', async () => {
      const next = LIST_KINDS[kind].map ? Object.fromEntries(Object.entries(settings[kind]).filter(([h]) => h !== item)) : settings[kind].filter((x) => x !== item);
      await persist({ [kind]: next });
      renderList(kind);
    });
    li.append(label, rm);
    ul.appendChild(li);
  }
}

function cleanHost(v) {
  let s = String(v || '').trim().toLowerCase();
  try {
    if (/^[a-z]+:\/\//.test(s)) s = new URL(s).hostname;
  } catch (_) {
    /* keep as typed */
  }
  return s.replace(/^www\./, '').replace(/\/.*$/, '');
}

async function addRule(kind) {
  const input = $(kind + 'Add');
  const isLang = !!LIST_KINDS[kind].lang;
  const value = isLang ? HRules.base(input.value) : cleanHost(input.value);
  if (!value) return;
  const patch = {};
  if (LIST_KINDS[kind].map) patch[kind] = { ...settings.alwaysSites, [value]: '' };
  else patch[kind] = HRules.addUnique(settings[kind], value);
  // A site (or language) cannot be both "always" and "never".
  const twin = { alwaysSites: 'neverSites', neverSites: 'alwaysSites', alwaysLangs: 'neverLangs', neverLangs: 'alwaysLangs' }[kind];
  if (LIST_KINDS[twin].map) patch[twin] = Object.fromEntries(Object.entries(settings[twin]).filter(([h]) => h !== value));
  else patch[twin] = (settings[twin] || []).filter((x) => x !== value);
  await persist(patch);
  if (!isLang) input.value = '';
  renderList(kind);
  renderList(twin);
}

/* -------------------------------------------------------- language filter */

const FILTER_MODES = [
  ['off', 'Translate every language'],
  ['exclude', "Don't translate these languages"],
  ['only', 'Only translate these languages'],
];

const langName = (code) => ((HLanguages.LANGUAGES.find(([c]) => HRules.base(c) === code) || [code, code])[1]).replace(/\s*\(.*\)$/, '');

/** One editor: a mode select, the chosen languages as removable tags, and an "add language" picker. */
function filterEditor(box, value, onChange) {
  box.textContent = '';
  const mode = document.createElement('select');
  for (const [v, label] of FILTER_MODES) {
    const o = document.createElement('option');
    o.value = v;
    o.textContent = label;
    mode.appendChild(o);
  }
  mode.value = value.mode || 'off';
  mode.addEventListener('change', () => onChange({ ...value, mode: mode.value }));
  box.appendChild(mode);
  if (mode.value === 'off') return;

  const tags = document.createElement('ul');
  tags.className = 'tags';
  for (const code of value.langs || []) {
    const li = document.createElement('li');
    li.append(langName(code) + ' (' + code + ')');
    const x = document.createElement('button');
    x.type = 'button';
    x.textContent = '×';
    x.title = 'Remove';
    x.addEventListener('click', () => onChange({ ...value, langs: value.langs.filter((c) => c !== code) }));
    li.appendChild(x);
    tags.appendChild(li);
  }
  box.appendChild(tags);
  if (mode.value === 'only' && !(value.langs || []).length) {
    const p = document.createElement('p');
    p.className = 'hint';
    p.textContent = 'Add at least one language, or everything is translated.';
    box.appendChild(p);
  }
  const add = document.createElement('div');
  add.className = 'add';
  const pick = document.createElement('select');
  fillLanguages(pick);
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.textContent = 'Add language';
  btn.addEventListener('click', () => {
    const code = HRules.base(pick.value);
    onChange({ ...value, langs: HRules.addUnique(value.langs, code) });
  });
  add.append(pick, btn);
  box.appendChild(add);
}

function renderFilters() {
  const f = settings.langFilter || { mode: 'off', langs: [], sites: {} };
  const save = async (next) => {
    await persist({ langFilter: next });
    renderFilters();
  };
  filterEditor($('filterGlobal'), { mode: f.mode, langs: f.langs }, (v) => save({ ...f, mode: v.mode, langs: v.langs }));

  const ul = $('filterSites');
  ul.textContent = '';
  const hosts = Object.keys(f.sites || {});
  if (!hosts.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = 'none';
    ul.appendChild(li);
  }
  for (const host of hosts) {
    const li = document.createElement('li');
    li.className = 'siteFilter';
    const head = document.createElement('div');
    head.className = 'head';
    const name = document.createElement('span');
    name.textContent = host;
    const rm = document.createElement('button');
    rm.type = 'button';
    rm.textContent = 'Remove';
    rm.addEventListener('click', () => {
      const sites = { ...f.sites };
      delete sites[host];
      save({ ...f, sites });
    });
    head.append(name, rm);
    const body = document.createElement('div');
    body.className = 'filter';
    li.append(head, body);
    ul.appendChild(li);
    filterEditor(body, f.sites[host], (v) => save({ ...f, sites: { ...f.sites, [host]: { mode: v.mode, langs: v.langs || [] } } }));
  }
}

function addFilterSite() {
  const host = cleanHost($('filterSiteAdd').value);
  if (!host) return;
  const f = settings.langFilter || { mode: 'off', langs: [], sites: {} };
  $('filterSiteAdd').value = '';
  persist({ langFilter: { ...f, sites: { ...(f.sites || {}), [host]: { mode: 'exclude', langs: [] } } } }).then(renderFilters);
}

/* --------------------------------------------------------------- hotkeys */

async function renderCommands() {
  const box = $('commands');
  box.textContent = '';
  if (!browser.commands || !browser.commands.getAll) return;
  const cmds = await browser.commands.getAll();
  for (const c of cmds) {
    if (c.name.startsWith('_')) continue;
    const row = document.createElement('div');
    row.className = 'cmd';
    const label = document.createElement('span');
    label.textContent = c.description || c.name;
    const input = document.createElement('input');
    input.type = 'text';
    input.value = c.shortcut || '';
    input.placeholder = 'none';
    input.spellcheck = false;
    const reset = document.createElement('button');
    reset.type = 'button';
    reset.textContent = 'Reset';
    const apply = async () => {
      $('cmdError').textContent = '';
      try {
        if (input.value.trim()) await browser.commands.update({ name: c.name, shortcut: input.value.trim() });
        else await browser.commands.update({ name: c.name, shortcut: '' });
        flashSaved();
      } catch (e) {
        $('cmdError').textContent = `"${input.value}" is not a valid shortcut: ${(e && e.message) || e}`;
      }
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') apply();
    });
    input.addEventListener('change', apply);
    reset.addEventListener('click', async () => {
      await browser.commands.reset(c.name);
      renderCommands();
    });
    row.append(label, input, reset);
    box.appendChild(row);
  }
}

/* ---------------------------------------------------------------- backup */

function exportBackup() {
  const out = { hermeneus: 1, exportedAt: new Date().toISOString(), settings: { ...settings } };
  if (!$('withKey').checked) delete out.settings.deeplKey;
  const blob = new Blob([JSON.stringify(out, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'hermeneus-settings.json';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

/** Take a backup file's settings object and keep only known keys of the right type. */
function sanitizeBackup(obj) {
  const src = obj && obj.hermeneus && obj.settings && typeof obj.settings === 'object' ? obj.settings : null;
  if (!src) return null;
  const out = {};
  for (const [k, def] of Object.entries(HSettings.DEFAULTS)) {
    if (!(k in src)) continue;
    const v = src[k];
    if (Array.isArray(def) ? Array.isArray(v) && v.every((x) => typeof x === 'string') : typeof def === 'object' ? v && typeof v === 'object' && !Array.isArray(v) : typeof v === typeof def) out[k] = v;
  }
  return out;
}

async function importBackup(file) {
  try {
    const parsed = JSON.parse(await file.text());
    const clean = sanitizeBackup(parsed);
    if (!clean || !Object.keys(clean).length) throw new Error('This does not look like a Hermeneus backup.');
    await persist(clean);
    $('backupMsg').textContent = `Restored ${Object.keys(clean).length} settings.`;
    await load();
  } catch (e) {
    $('backupMsg').textContent = `Could not restore: ${(e && e.message) || e}`;
  }
}

/* ------------------------------------------------------------------ init */

const SIMPLE = ['lang:targetLanguage', 'engine', 'selection', 'hoverKey', 'originalKey', 'sourceBadge'];

async function load() {
  settings = await HSettings.load(browser.storage.local);
  $('lang').value = settings.targetLanguage;
  $('engine').value = settings.engine;
  $('deepl').value = settings.deeplKey;
  $('disk').checked = settings.diskCache;
  $('pagePrompt').checked = settings.pagePrompt;
  $('followLinks').checked = settings.followLinks;
  $('selection').value = settings.selection;
  $('hoverKey').value = settings.hoverKey;
  $('originalKey').value = settings.originalKey;
  $('sourceBadge').value = settings.sourceBadge;
  const yt = { ...HSettings.DEFAULTS.youtube, ...(settings.youtube || {}) };
  $('ytEnabled').checked = yt.enabled;
  $('ytTitlesOnly').checked = yt.markTitlesOnly;
  $('ytChannels').checked = yt.keepChannelNames;
  $('ytExtra').value = yt.extraSkipSelectors;
  $('debugMarks').checked = settings.debugMarks;
  renderFilters();
  $('dictionary').value = settings.dictionary;
  for (let i = 0; i < 3; i++) $('fav' + i).value = (settings.favorites || [])[i] || '';
  for (const k of Object.keys(LIST_KINDS)) renderList(k);
}

async function init() {
  fillLanguages($('lang'), { blank: 'Same as the browser' });
  for (let i = 0; i < 3; i++) fillLanguages($('fav' + i), { blank: '(none)' });
  fillLanguages($('alwaysLangsAdd'));
  fillLanguages($('neverLangsAdd'));
  await load();
  refreshCache();
  refreshDiag();
  renderCommands();
  $('diagRefresh').addEventListener('click', refreshDiag);

  for (const spec of SIMPLE) {
    const [id, key] = spec.split(':');
    $(id).addEventListener('change', () => persist({ [key || id]: $(id).value }));
  }
  $('deepl').addEventListener('change', () => persist({ deeplKey: $('deepl').value.trim() }));
  $('disk').addEventListener('change', () => persist({ diskCache: $('disk').checked }));
  $('pagePrompt').addEventListener('change', () => persist({ pagePrompt: $('pagePrompt').checked }));
  $('followLinks').addEventListener('change', () => persist({ followLinks: $('followLinks').checked }));
  $('dictionary').addEventListener('change', () => persist({ dictionary: $('dictionary').value }));
  for (let i = 0; i < 3; i++) {
    $('fav' + i).addEventListener('change', () => {
      const favs = [0, 1, 2].map((j) => $('fav' + j).value).filter(Boolean);
      persist({ favorites: [...new Set(favs)] });
    });
  }
  for (const b of document.querySelectorAll('button[data-add]')) b.addEventListener('click', () => addRule(b.dataset.add));
  for (const k of ['alwaysSites', 'neverSites']) {
    $(k + 'Add').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') addRule(k);
    });
  }
  const saveYoutube = () =>
    persist({
      youtube: {
        enabled: $('ytEnabled').checked,
        markTitlesOnly: $('ytTitlesOnly').checked,
        keepChannelNames: $('ytChannels').checked,
        extraSkipSelectors: $('ytExtra').value,
      },
    });
  for (const id of ['ytEnabled', 'ytTitlesOnly', 'ytChannels', 'ytExtra']) $(id).addEventListener('change', saveYoutube);
  $('debugMarks').addEventListener('change', () => persist({ debugMarks: $('debugMarks').checked }));
  $('filterSiteBtn').addEventListener('click', addFilterSite);
  $('filterSiteAdd').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') addFilterSite();
  });
  $('export').addEventListener('click', exportBackup);
  $('importBtn').addEventListener('click', () => $('importFile').click());
  $('importFile').addEventListener('change', () => {
    const f = $('importFile').files[0];
    if (f) importBackup(f);
    $('importFile').value = '';
  });
  $('clear').addEventListener('click', async () => {
    await browser.runtime.sendMessage({ type: 'clearCache' });
    refreshCache();
    flashSaved();
  });
}

init();

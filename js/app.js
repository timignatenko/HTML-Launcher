import { boot } from './sandbox.js';
import { t, size, setLanguage, language, languages } from './i18n.js';
import { ProjectError, openProject, fileFromText, fromInput, fromTransfer, readText, isPage, isText, baseName } from './project.js';

const $ = selector => document.querySelector(selector);
const $$ = selector => [...document.querySelectorAll(selector)];
const on = (selector, type, listener) => $(selector).addEventListener(type, listener);

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === 'class') el.className = value;
    else if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else if (key in el) el[key] = value;
    else el.setAttribute(key, value);
  }
  el.append(...children);
  return el;
}
function icon(...paths) {
  const make = tag => document.createElementNS('http://www.w3.org/2000/svg', tag);
  const svg = make('svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of paths) { const path = make('path'); path.setAttribute('d', d); svg.append(path); }
  return svg;
}
const PAGE_ICON = ['M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zM14 2v6h6', 'M8 13h8M8 17h8'];

const EXAMPLE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Example</title>
<style>
  body { margin: 0; min-height: 100vh; display: grid; place-content: center; gap: 18px;
         text-align: center; font: 17px/1.5 system-ui, sans-serif;
         background: light-dark(#f3f5f9, #0e1116); color: light-dark(#12151c, #eef1f6); }
  h1 { margin: 0; font-size: clamp(28px, 7vw, 44px); letter-spacing: -.03em; }
  p { margin: 0; opacity: .75; }
  button { justify-self: center; padding: 14px 26px; border: 0; border-radius: 999px;
           background: #2f4de0; color: #fff; font: 600 16px system-ui, sans-serif; cursor: pointer; }
</style>
</head>
<body>
<h1>It works</h1>
<p>HTML, CSS and JavaScript are running.</p>
<button id="button">Pressed 0 times</button>
<script>
  const button = document.getElementById("button");
  let count = 0;
  button.onclick = () => {
    button.textContent = "Pressed " + (++count) + " times";
    console.log("Pressed", count);
  };
</script>
</body>
</html>
`;

const app = {
  screen: '',
  project: null,      // { name, page, files }
  online: false,      // never remembered: each project starts without internet
  draft: null,        // text in the editor that has not been run yet
  unsaved: false,
  frame: null,
  port: null,
  running: false,
  hosts: new Set(),
  missing: new Set(),
  logs: 0,
  incoming: null,
};

// ---------- Small things: settings, messages, questions ----------

const settings = {
  get(key) { try { return localStorage.getItem('htmllauncher.' + key) || ''; } catch { return ''; } },
  set(key, value) { try { value ? localStorage.setItem('htmllauncher.' + key, value) : localStorage.removeItem('htmllauncher.' + key); } catch { /* storage is off */ } },
};

let toastTimer;
function toast(text) {
  $('#toast').textContent = text;
  $('#toast').classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('#toast').classList.remove('show'), 3000);
}

function ask(text, yes, no) {
  const dialog = $('#ask');
  if (dialog.open) return Promise.resolve(false);
  $('#askText').textContent = text;
  $('#askYes').textContent = yes;
  $('#askNo').textContent = no;
  return new Promise(done => {
    dialog.returnValue = '';
    $('#askYes').onclick = () => dialog.close('yes');
    $('#askNo').onclick = () => dialog.close('');
    dialog.onclose = () => done(dialog.returnValue === 'yes');
    dialog.showModal();
  });
}
const mayLeave = async () => !app.unsaved || ask(t('leaveAsk'), t('close'), t('stay'));

const COLORS = { light: '#f3f5f9', dark: '#0e1116' };
function switchTheme() {
  const system = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  const next = (document.documentElement.dataset.theme || system) === 'dark' ? 'light' : 'dark';
  const saved = next === system ? '' : next; // same as the system: follow the system
  if (saved) document.documentElement.dataset.theme = saved; else delete document.documentElement.dataset.theme;
  for (const meta of $$('meta[name=theme-color]')) meta.content = COLORS[saved || (meta.media.includes('dark') ? 'dark' : 'light')];
  settings.set('theme', saved);
}

function save(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = h('a', { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

// ---------- Screens ----------

function show(screen) {
  const changed = app.screen !== screen;
  app.screen = screen;
  for (const name of ['home', 'code', 'invite', 'run']) $('#' + name).classList.toggle('hidden', name !== screen);
  $('#guide').classList.toggle('hidden', screen === 'run' || screen === 'code');
  render();
  if (!changed) return;
  scrollTo(0, 0);
  $(`#${screen} [tabindex="-1"]`)?.focus({ preventScroll: true });
}

function listNames(names) {
  const list = [...names], shown = list.slice(0, 4).join(', ');
  return list.length > 4 ? `${shown} ${t('more', list.length - 4)}` : shown;
}

function render() {
  const { project, online } = app;
  document.title = project && app.screen !== 'home' ? `${project.name} · HTML Launcher` : t('title');
  $('#codeTitle').textContent = project ? baseName(project.page) : t('codeNew');
  if (app.incoming) $('#inviteText').textContent = t('askLead', app.incoming[0].path);
  $('#netBtn').setAttribute('aria-checked', online);
  $('#netBtn').setAttribute('aria-label', t('allowNet'));
  $('#netBtn').title = t(online ? 'blockNet' : 'allowNet');
  $('#netText').textContent = t(online ? 'netOn' : 'netOff');
  $('#needNet').classList.toggle('hidden', online || !app.hosts.size);
  $('#needNetText').textContent = t('needNet', listNames(app.hosts));
  $('#needFiles').classList.toggle('hidden', !app.missing.size);
  $('#needFilesText').textContent = t('needFiles', listNames(app.missing));
  $('#logs').classList.toggle('hidden', !app.logs);
  $('#logsTitle').textContent = `${t('console')} · ${app.logs}`;
  for (const el of $$('.log small[data-line]')) el.textContent = t('line', el.dataset.line);
  if (!project) return;
  const { files, page, name } = project;
  $('#runTitle').textContent = $('#stageName').textContent = baseName(page) !== name ? `${name} · ${page}` : name;
  const total = [...files.values()].reduce((sum, blob) => sum + blob.size, 0);
  $('#runStatus').textContent = [t(app.running ? 'running' : 'starting'), size(total), files.size > 1 && t('files', files.size)].filter(Boolean).join(' · ');
  if (app.frame) app.frame.title = t('preview');
  const others = [...files.keys()].filter(path => isPage(path) && path !== page).sort();
  $('#pages').classList.toggle('hidden', !others.length);
  $('#pagesList').replaceChildren(...others.map(path => h('div', { class: 'file-item' },
    h('div', { class: 'file-icon' }, icon(...PAGE_ICON)),
    h('div', {}, h('div', { class: 'file-name', title: path }, path), h('div', { class: 'file-meta' }, size(files.get(path).size))),
    h('button', { class: 'btn btn-sm', type: 'button', 'aria-label': `${t('open')}: ${path}`, onclick: () => openPage(path) }, t('open')))));
}

// ---------- Opening ----------

async function open(list) {
  if (!list.length || !await mayLeave()) return;
  try {
    const project = await openProject(list);
    Object.assign(app, { project, online: false, draft: null, unsaved: false });
    await run();
  } catch (error) {
    console.warn(error);
    toast(t(error instanceof ProjectError ? 'e_' + error.message : 'e_read'));
  }
}
const attempt = action => async (...args) => {
  try { await action(...args); } catch (error) { console.warn(error); toast(t(error instanceof ProjectError ? 'e_' + error.message : 'e_read')); }
};

function openPage(path, hash = '') {
  if (!app.project?.files.has(path) || !isPage(path)) return;
  keepDraft();
  app.project.page = path;
  run(hash);
}

function addFiles(list) {
  if (!app.project || !list.length) return;
  const { files, page } = app.project;
  const folder = page.replace(/[^/]*$/, '');
  for (const { path: name, blob } of list) {
    const same = (a, b) => a.toLowerCase() === b.toLowerCase();
    const wanted = [...app.missing].filter(path => same(baseName(path), name));
    for (const path of wanted.length ? wanted : [folder + name]) files.set(path, blob.slice(0, blob.size, fileFromText(path, '').type));
  }
  run();
}

async function closeProject() {
  if (!await mayLeave()) return;
  stop();
  Object.assign(app, { project: null, online: false, draft: null, unsaved: false });
  $('#codeInput').value = '';
  show('home');
}

// ---------- Running ----------
// launcher (strict policy) > frame/*.html (own policy, no scripts) > sandbox without an origin (the page).
// The middle frame gives the page its own network policy; the sandbox keeps it away from the launcher,
// from its storage and from every other site on the same github.io address.

function stop() {
  app.port?.close();
  app.frame?.remove();
  Object.assign(app, { frame: null, port: null, running: false, logs: 0 });
  app.hosts.clear();
  app.missing.clear();
  $('#logsList').replaceChildren();
}

const decoded = new WeakMap();
async function textOf(blob) {
  if (!decoded.has(blob)) decoded.set(blob, await readText(blob));
  return decoded.get(blob);
}

async function run(hash = '') {
  stop();
  const { project, online } = app;
  const { page, files } = project;
  show('run');

  const html = await textOf(files.get(page));
  const texts = new Map(), other = new Map();
  await Promise.all([...files].map(async ([path, blob]) => {
    if (path === page) return;
    if (isText(path)) texts.set(path, await textOf(blob)); else other.set(path, blob);
  }));
  if (app.project !== project || project.page !== page || app.frame) return; // something else was opened meanwhile

  const allow = 'fullscreen; autoplay; gamepad';
  const frame = app.frame = h('iframe', { title: t('preview'), allow, referrerPolicy: 'no-referrer', src: online ? 'frame/online.html' : 'frame/offline.html' });
  frame.addEventListener('load', () => {
    const shell = frame.contentDocument;
    if (app.frame !== frame) return;
    if (!shell?.querySelector('meta[name=html-launcher][content=frame]')) return toast(t('e_frame'));
    const box = shell.createElement('iframe');
    box.title = t('preview');
    box.allow = allow;
    // never allow-same-origin and never allow-top-navigation
    box.sandbox = 'allow-scripts allow-forms allow-modals allow-pointer-lock allow-downloads' + (online ? ' allow-popups allow-popups-to-escape-sandbox' : '');
    frame.contentWindow.addEventListener('message', event => {
      if (event.source !== box.contentWindow || event.data !== 'html-launcher:ready' || app.frame !== frame) return;
      app.port?.close();
      const channel = new MessageChannel();
      app.port = channel.port1;
      app.port.onmessage = ({ data }) => app.frame === frame && receive(data);
      box.contentWindow.postMessage({ page, html, texts, files: other, online, hash }, '*', [channel.port2]);
      app.running = true;
      render();
    });
    box.srcdoc = `<script src="data:text/javascript;charset=utf-8,${encodeURIComponent(`(${boot})()`)}"><\/script>`;
    shell.body.append(box);
  }, { once: true });
  $('#stageBox').replaceChildren(frame);
}

// Everything here comes from the opened page: check it, cut it, show it as plain text only.
function receive(data) {
  if (!data || typeof data !== 'object') return;
  const text = (value, limit) => typeof value === 'string' ? value.slice(0, limit) : '';
  if (data.log) return addLog(['warn', 'error'].includes(data.log) ? data.log : 'log', text(data.text, 2000), Number(data.line) || 0, text(data.file, 200));
  if (data.escape) return leaveFull();
  if (data.open) return openPage(text(data.open, 1000), text(data.hash, 1000));
  const set = data.host ? app.hosts : data.missing ? app.missing : null;
  const name = text(data.host || data.missing, 200);
  if (!set || !name || set.has(name) || set.size >= 50 || app.project.files.has(name)) return;
  set.add(name);
  render();
}

let pendingLogs = [];
function addLog(level, text, line, file) {
  app.logs++;
  if (!pendingLogs.length) requestAnimationFrame(flushLogs);
  pendingLogs.push(h('div', { class: 'log ' + level }, h('span', {}, text), ...!line ? [] : [file ? h('small', {}, `${file}:${line}`) : h('small', { 'data-line': line }, t('line', line))]));
  if (pendingLogs.length > 200) pendingLogs.shift();
}
function flushLogs() {
  const list = $('#logsList');
  const atEnd = list.scrollHeight - list.scrollTop - list.clientHeight < 24;
  if (app.logs) list.append(...pendingLogs);
  pendingLogs = [];
  while (list.childElementCount > 200) list.firstChild.remove();
  $('#logs').classList.toggle('hidden', !app.logs);
  $('#logsTitle').textContent = `${t('console')} · ${app.logs}`;
  if (atEnd) list.scrollTop = list.scrollHeight;
}

function setOnline(online) {
  app.online = online;
  run();
}

// ---------- Full screen ----------

function enterFull() {
  $('#stage').classList.add('full');
  $('#stage').requestFullscreen?.().catch(() => {}); // iPhone has no such call: the page still fills the window
  $('#stageExit').focus();
}
function leaveFull() {
  if (!$('#stage').classList.contains('full')) return;
  $('#stage').classList.remove('full');
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  $('#fullBtn').focus();
}

// ---------- Code ----------

async function showCode(text) {
  const input = $('#codeInput');
  if (text !== undefined) { app.draft = text; app.unsaved = true; }
  input.value = app.draft ?? (app.project ? await textOf(app.project.files.get(app.project.page)) : '');
  show('code');
  input.scrollTop = input.scrollLeft = 0;
  input.setSelectionRange(0, 0);
  if (matchMedia('(pointer: fine)').matches) input.focus({ preventScroll: true });
}
function keepDraft() {
  if (app.draft === null || !app.project) return;
  app.project.files.set(app.project.page, fileFromText(app.project.page, app.draft));
  app.draft = null;
}
function runCode() {
  const text = $('#codeInput').value;
  if (!text.trim()) return toast(t('e_empty'));
  if (!app.project) app.project = { name: 'page.html', page: 'page.html', files: new Map([['page.html', fileFromText('page.html', text)]]) };
  keepDraft();
  run();
}
function saveCode() {
  const text = $('#codeInput').value;
  if (!text.trim()) return toast(t('e_empty'));
  save(new Blob([text], { type: 'text/html;charset=utf-8' }), app.project ? baseName(app.project.page) : 'page.html');
  app.unsaved = false;
  toast(t('saved'));
}

// ---------- Language menu ----------

function applyLanguage(code) {
  setLanguage(code);
  if (matchMedia('(pointer: coarse)').matches) $('[data-t=dropTitle]').textContent = t('touchTitle');
  $('#langName').textContent = languages[language];
  for (const button of $$('#langMenu button')) button.setAttribute('aria-checked', button.lang === language);
  render();
}
function languageMenu() {
  const box = $('#langBox'), button = $('#langBtn'), menu = $('#langMenu');
  menu.replaceChildren(...Object.entries(languages).map(([code, name]) => h('button', {
    type: 'button', role: 'menuitemradio', lang: code, tabIndex: -1,
    onclick() { applyLanguage(code); settings.set('lang', code === 'en' ? '' : code); toggle(false, true); },
  }, name)));
  const items = [...menu.children];
  const isOpen = () => !menu.classList.contains('hidden');
  const toggle = (state, focusButton) => {
    menu.classList.toggle('hidden', !state);
    button.setAttribute('aria-expanded', state);
    if (state) items.find(item => item.lang === language).focus();
    else if (focusButton) button.focus();
  };
  button.addEventListener('click', () => toggle(!isOpen()));
  addEventListener('pointerdown', event => { if (isOpen() && !box.contains(event.target)) toggle(false); });
  addEventListener('blur', () => { if (isOpen()) toggle(false); }); // a click inside the preview
  box.addEventListener('focusout', event => { if (event.relatedTarget && !box.contains(event.relatedTarget)) toggle(false); });
  box.addEventListener('keydown', event => {
    if (!isOpen()) { if (event.key === 'ArrowDown') { event.preventDefault(); toggle(true); } return; }
    const at = items.indexOf(document.activeElement), n = items.length;
    const next = { ArrowDown: (at + 1) % n, ArrowUp: (at - 1 + n) % n, Home: 0, End: n - 1 }[event.key];
    if (next !== undefined) { event.preventDefault(); items[next].focus(); }
    if (event.key === 'Escape') toggle(false, true);
  });
}

// ---------- Controls ----------

function controls() {
  const click = (selector, action) => on(selector, 'click', attempt(action));
  const pick = (input, action) => on(input, 'change', attempt(event => {
    const list = fromInput(event.target);
    event.target.value = '';
    return action(list);
  }));
  click('#themeBtn', switchTheme);
  click('#openBtn', () => $('#fileInput').click());
  click('#pasteBtn', () => showCode());
  click('#folderBtn', event => { event.stopPropagation(); $('#folderInput').click(); });
  click('#exampleBtn', event => { event.stopPropagation(); return open([{ path: 'example.html', blob: new Blob([EXAMPLE]) }]); });
  click('#dropZone', () => $('#fileInput').click());
  pick('#fileInput', open);
  pick('#folderInput', open);
  pick('#addInput', addFiles);

  click('#codeRun', runCode);
  click('#codeSave', saveCode);
  click('#codeClear', () => { const input = $('#codeInput'); input.value = app.draft = ''; app.unsaved = !!app.project; input.focus(); });
  click('#codeBack', () => show(app.project ? 'run' : 'home'));
  on('#codeInput', 'input', event => { app.draft = event.target.value; app.unsaved = !!(app.draft || app.project); });
  on('#codeInput', 'keydown', event => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); runCode(); }
    if (event.key === 'Tab' && !event.shiftKey && !event.altKey && !event.ctrlKey) { event.preventDefault(); document.execCommand('insertText', false, '  '); }
  });

  click('#inviteYes', () => { const list = app.incoming; app.incoming = null; return open(list); });
  click('#inviteNo', () => { app.incoming = null; show('home'); });

  click('#closeBtn', closeProject);
  click('#restartBtn', () => run());
  click('#stageRestart', () => run());
  click('#editBtn', () => showCode());
  click('#netBtn', () => setOnline(!app.online));
  click('#needNetBtn', () => setOnline(true));
  click('#needFilesBtn', () => $('#addInput').click());
  click('#logsClear', () => { app.logs = 0; $('#logsList').replaceChildren(); render(); });
  click('#fullBtn', enterFull);
  click('#stageExit', leaveFull);
  for (const button of $$('#widths button')) {
    button.setAttribute('aria-pressed', !button.dataset.w);
    button.addEventListener('click', () => {
      $('#stageBox').dataset.w = button.dataset.w;
      for (const other of $$('#widths button')) other.setAttribute('aria-pressed', other === button);
    });
  }
  document.addEventListener('fullscreenchange', () => { if (!document.fullscreenElement) leaveFull(); });
  addEventListener('keydown', event => { if (event.key === 'Escape') leaveFull(); });

  if (!('webkitdirectory' in document.createElement('input')) || matchMedia('(pointer: coarse)').matches) $('#folderBtn').classList.add('hidden');

  let depth = 0;
  const hasFiles = event => [...event.dataTransfer?.types || []].includes('Files');
  const dragging = state => document.body.classList.toggle('dragging', state);
  addEventListener('dragenter', event => { if (hasFiles(event)) { depth++; dragging(true); } });
  addEventListener('dragleave', event => { if (hasFiles(event) && --depth <= 0) { depth = 0; dragging(false); } });
  addEventListener('dragover', event => { if (hasFiles(event)) event.preventDefault(); });
  addEventListener('drop', attempt(async event => {
    depth = 0;
    dragging(false);
    if (!hasFiles(event)) return;
    event.preventDefault();
    await open(await fromTransfer(event.dataTransfer));
  }));
  addEventListener('paste', attempt(async event => {
    if (event.clipboardData?.files.length) { event.preventDefault(); return open(await fromTransfer(event.clipboardData)); }
    if (event.target.closest?.('input,textarea') || app.screen !== 'home') return;
    const text = event.clipboardData?.getData('text') || '';
    if (/<[a-z!]/i.test(text)) { event.preventDefault(); return showCode(text); }
  }));
  addEventListener('beforeunload', event => { if (app.unsaved) { event.preventDefault(); event.returnValue = ''; } });
}

// ---------- Start ----------

// Files sent through the system "Share" menu wait in a cache filled by sw.js.
// Any site could post there, so such a file is never started without a question.
async function takeShared() {
  if (!new URLSearchParams(location.search).has('shared')) return;
  history.replaceState(null, '', location.pathname);
  const cache = await caches.open('htmllauncher-inbox');
  const list = [];
  for (const key of await cache.keys()) {
    const response = await cache.match(key);
    list.push({ path: decodeURIComponent(response.headers.get('x-name') || 'page.html'), blob: await response.blob() });
  }
  await caches.delete('htmllauncher-inbox');
  if (!list.length) return;
  app.incoming = list;
  show('invite');
}

function start() {
  languageMenu();
  applyLanguage(settings.get('lang'));
  if (window.top !== window.self) {
    $('main').replaceChildren(h('p', { class: 'notice' }, h('span', {}, t('framed')), h('a', { class: 'btn btn-sm', href: location.href, target: '_blank', rel: 'noopener' }, t('openSelf'))));
    on('#themeBtn', 'click', switchTheme);
    return;
  }
  controls();
  show('home');
  attempt(takeShared)();
  // "Open with" in the installed app
  window.launchQueue?.setConsumer(attempt(async ({ files }) => {
    if (files?.length) await open(await Promise.all(files.map(async handle => { const blob = await handle.getFile(); return { path: blob.name, blob }; })));
  }));
  if ('serviceWorker' in navigator) {
    const url = window.trustedTypes ? trustedTypes.createPolicy('html-launcher', { createScriptURL: () => 'sw.js' }).createScriptURL('') : 'sw.js';
    navigator.serviceWorker.register(url, { updateViaCache: 'none' }).catch(() => {});
  }
}
start();

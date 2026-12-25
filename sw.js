// Keeps the launcher working without internet. GitHub Pages has no build step here, so nothing depends on a version
// number: every file is checked against the site first (a short "not modified" answer) and the saved copy is the fallback.
// Opened pages never pass through this file: they live in a sandbox that service workers do not control.
const CACHE = 'htmllauncher-app';
const INBOX = 'htmllauncher-inbox';
const FILES = ['./', 'css/style.css', 'js/early.js', 'js/app.js', 'js/i18n.js', 'js/project.js', 'js/sandbox.js',
  'frame/offline.html', 'frame/online.html', 'fonts/inter-latin.woff2', 'fonts/inter-cyrillic.woff2', 'fonts/space-grotesk.woff2',
  'images/icon.svg', 'images/icon-32.png', 'images/icon-180.png', 'images/icon-192.png', 'manifest.webmanifest'];
const known = new Set(FILES.map(file => new URL(file, location).href));

addEventListener('install', event => event.waitUntil((async () => {
  await (await caches.open(CACHE)).addAll(FILES.map(file => new Request(file, { cache: 'reload' })));
  await skipWaiting();
})()));

// Other projects on the same github.io address have their own caches: leave them alone.
addEventListener('activate', event => event.waitUntil((async () => {
  for (const name of await caches.keys()) if (name.startsWith('htmllauncher-') && name !== CACHE && name !== INBOX) await caches.delete(name);
  await clients.claim();
})()));

async function answer(request, key) {
  const cache = await caches.open(CACHE);
  const saved = await cache.match(key);
  if (saved && /\.woff2$/.test(key)) return saved;
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), saved ? 3000 : 30000);
  try {
    const fresh = await fetch(request.mode === 'navigate' ? request.url : request, { cache: 'no-cache', signal: stop.signal });
    if (fresh.ok) { await cache.put(key, fresh.clone()); return fresh; }
    return saved || fresh;
  } catch {
    return saved || Response.error();
  } finally {
    clearTimeout(timer);
  }
}

// "Share" from another app: keep the files until the launcher asks about them
async function receive(request) {
  const form = await request.formData();
  await caches.delete(INBOX);
  const cache = await caches.open(INBOX);
  const files = form.getAll('files').filter(file => file instanceof File && file.size);
  const text = String(form.get('text') || '');
  if (!files.length && /<[a-z!]/i.test(text)) files.push(new File([text], 'page.html'));
  let n = 0;
  for (const file of files.slice(0, 100)) await cache.put(`inbox/${++n}`, new Response(file, { headers: { 'x-name': encodeURIComponent(file.name) } }));
  return Response.redirect('./?shared=1', 303);
}

addEventListener('fetch', event => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method === 'POST' && url.href === new URL('share', location).href) return event.respondWith(receive(request));
  if (request.method !== 'GET') return;
  url.search = url.hash = '';
  const key = url.href.replace(/\/index\.html$/, '/');
  if (known.has(key)) event.respondWith(answer(request, key));
});

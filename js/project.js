// Turns whatever was opened (a page, several files, a folder, a ZIP) into one project:
// { name, page, files: Map(path -> Blob) }. Nothing is executed or parsed as HTML here.

export const MAX_BYTES = 100 * 1024 * 1024;
export const MAX_FILES = 3000;

const TYPES = {
  html: 'text/html', htm: 'text/html', xhtml: 'text/html', css: 'text/css', js: 'text/javascript', mjs: 'text/javascript',
  json: 'application/json', map: 'application/json', txt: 'text/plain', md: 'text/plain', csv: 'text/csv', xml: 'application/xml',
  svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  avif: 'image/avif', ico: 'image/x-icon', bmp: 'image/bmp', woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4', aac: 'audio/aac', flac: 'audio/flac',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', wasm: 'application/wasm', pdf: 'application/pdf',
  glb: 'model/gltf-binary', gltf: 'model/gltf+json',
};
const SKIP = /(^|\/)(__MACOSX|node_modules|\.git|\.svn|\.DS_Store|Thumbs\.db|desktop\.ini)(\/|$)/i;

export class ProjectError extends Error {}
const fail = code => { throw new ProjectError(code); };

export const extension = path => /\.([^./]+)$/.exec(path)?.[1].toLowerCase() || '';
export const typeOf = path => TYPES[extension(path)] || 'application/octet-stream';
export const isPage = path => typeOf(path) === 'text/html';
export const isText = path => /^text\/(html|css|javascript)$/.test(typeOf(path));
export const baseName = path => path.slice(path.lastIndexOf('/') + 1);

export function cleanPath(path) {
  const out = [];
  for (const part of String(path).replace(/\\/g, '/').split('/')) {
    if (part === '..') out.pop();
    else if (part && part !== '.') out.push(part);
  }
  return out.join('/').normalize('NFC'); // macOS stores "й" and "é" as two characters
}

function decodeAs(label, bytes, fatal = false) {
  try { return new TextDecoder(label, { fatal }).decode(bytes); } catch { return null; }
}

// Old pages are often not in UTF-8: honour the byte order mark, then a valid UTF-8, then <meta charset>.
export async function readText(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return decodeAs('utf-16le', bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return decodeAs('utf-16be', bytes);
  const utf8 = decodeAs('utf-8', bytes, true);
  if (utf8 !== null) return utf8;
  const head = decodeAs('windows-1252', bytes.subarray(0, 2048));
  const label = /charset\s*=\s*["']?\s*([\w-]+)/i.exec(head)?.[1];
  return (label && !/^utf-?8$/i.test(label) && decodeAs(label, bytes)) || decodeAs('utf-8', bytes);
}

// ---------- ZIP: only what the browser can unpack itself, with hard limits ----------

async function inflate(blob, limit) {
  const chunks = [];
  let size = 0;
  const reader = blob.stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return new Blob(chunks);
    size += value.length;
    if (size > limit) { reader.cancel().catch(() => {}); fail('size'); } // the archive lied about its size
    chunks.push(value);
  }
}

export async function unzip(file) {
  if (file.size > MAX_BYTES) fail('size');
  const view = async (from, to) => new DataView(await file.slice(from, to).arrayBuffer());
  const tailAt = Math.max(0, file.size - 65557);
  const tail = await view(tailAt, file.size);
  let end = tail.byteLength - 22;
  while (end >= 0 && tail.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0) fail('zip');
  const count = tail.getUint16(end + 10, true);
  const dirSize = tail.getUint32(end + 12, true);
  const dirAt = tail.getUint32(end + 16, true);
  if (dirAt + dirSize > file.size) fail('zip');
  if (count > MAX_FILES * 4) fail('many');

  const dir = await view(dirAt, dirAt + dirSize);
  const entries = [];
  let total = 0;
  for (let i = 0, at = 0; i < count; i++) {
    if (at + 46 > dir.byteLength || dir.getUint32(at, true) !== 0x02014b50) fail('zip');
    const flags = dir.getUint16(at + 8, true);
    const method = dir.getUint16(at + 10, true);
    const packed = dir.getUint32(at + 20, true);
    const size = dir.getUint32(at + 24, true);
    const [nameLen, extraLen, noteLen] = [28, 30, 32].map(o => dir.getUint16(at + o, true));
    if (at + 46 + nameLen > dir.byteLength) fail('zip');
    const raw = new Uint8Array(dir.buffer, at + 46, nameLen);
    const name = decodeAs('utf-8', raw, true) ?? decodeAs('ibm866', raw);
    const offset = dir.getUint32(at + 42, true);
    at += 46 + nameLen + extraLen + noteLen;
    if (/[\\/]$/.test(name) || SKIP.test(name.replace(/\\/g, '/'))) continue;
    if (flags & 1 || (method !== 0 && method !== 8)) fail('zip');
    total += size;
    entries.push({ path: name, method, packed, size, offset });
  }
  if (total > MAX_BYTES) fail('size');
  if (entries.length > MAX_FILES) fail('many');

  const out = [];
  let left = MAX_BYTES;
  const queue = entries.values();
  await Promise.all(Array.from({ length: 8 }, async () => {
    for (const e of queue) {
      const head = await view(e.offset, e.offset + 30);
      if (head.byteLength < 30 || head.getUint32(0, true) !== 0x04034b50) fail('zip');
      const from = e.offset + 30 + head.getUint16(26, true) + head.getUint16(28, true);
      const data = file.slice(from, from + e.packed);
      const blob = e.method ? await inflate(data, e.size) : data;
      if ((left -= blob.size) < 0) fail('size');
      out.push({ path: e.path, blob });
    }
  }));
  return out;
}

// ---------- Files from the picker, drag and drop, the clipboard ----------

export const fromInput = input => [...input.files].map(file => ({ path: file.webkitRelativePath || file.name, blob: file }));

export async function fromTransfer(data) {
  const roots = [...data.items || []].filter(i => i.kind === 'file').map(i => i.webkitGetAsEntry?.() || i.getAsFile());
  if (!roots.length) return [...data.files || []].map(file => ({ path: file.name, blob: file }));
  const out = [];
  const walk = async entry => {
    if (!entry) return;
    if (entry instanceof File) return void out.push({ path: entry.name, blob: entry });
    const path = entry.fullPath.slice(1);
    if (SKIP.test(path)) return;
    if (out.length > MAX_FILES) fail('many');
    if (entry.isFile) return void out.push({ path, blob: await new Promise((ok, no) => entry.file(ok, no)) });
    const reader = entry.createReader();
    for (;;) {
      const batch = await new Promise((ok, no) => reader.readEntries(ok, no));
      if (!batch.length) return;
      for (const child of batch) await walk(child);
    }
  };
  for (const root of roots) await walk(root);
  return out;
}

const typed = (path, blob) => blob.type === typeOf(path) ? blob : blob.slice(0, blob.size, typeOf(path));

// A folder usually wraps everything into one top directory: "/style.css" must mean the project root.
function withoutCommonFolder(list) {
  const top = list[0].path.split('/')[0] + '/';
  return list.every(f => f.path.startsWith(top)) ? list.map(f => ({ ...f, path: f.path.slice(top.length) })) : list;
}

const attr = text => text.replace(/[&"<>]/g, c => `&#${c.charCodeAt(0)};`);

// Only styles and scripts, no page: make a blank page that uses them.
function blankPage(list) {
  const pick = type => list.filter(f => typeOf(f.path) === type).map(f => attr(f.path));
  return `<!doctype html>\n<html>\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n${
    pick('text/css').map(p => `<link rel="stylesheet" href="${p}">\n`).join('')}</head>\n<body>\n${
    pick('text/javascript').map(p => `<script src="${p}"><\/script>\n`).join('')}</body>\n</html>\n`;
}

export async function openProject(list) {
  list = list.filter(f => !SKIP.test(f.path));
  if (!list.length) fail('type');
  let name = list.length === 1 ? baseName(list[0].path) : '';
  if (list.length === 1 && extension(name) === 'zip') {
    try { list = await unzip(list[0].blob); } catch (e) { throw e instanceof ProjectError ? e : new ProjectError('zip'); }
    if (!list.length) fail('type');
  }
  if (list.length > MAX_FILES) fail('many');
  if (list.reduce((sum, f) => sum + f.blob.size, 0) > MAX_BYTES) fail('size');
  list = list.map(f => ({ path: cleanPath(f.path), blob: f.blob }));
  if (!name) name = list[0].path.includes('/') ? list[0].path.split('/')[0] : '';
  while (list[0].path.includes('/')) {
    const next = withoutCommonFolder(list);
    if (next === list) break;
    list = next;
  }

  // A page saved as .txt is still a page.
  if (list.length === 1 && extension(list[0].path) === 'txt' && /<(!doctype|html|body|script|div|h1|p)\b/i.test(await readText(list[0].blob))) {
    list = [{ path: list[0].path + '.html', blob: list[0].blob }];
  }
  const depth = path => path.split('/').length;
  const pages = list.filter(f => isPage(f.path)).map(f => f.path)
    .sort((a, b) => depth(a) - depth(b) || /^index\./i.test(baseName(b)) - /^index\./i.test(baseName(a)) || a.localeCompare(b));
  if (!pages.length) {
    if (!list.some(f => /^text\/(css|javascript)$/.test(typeOf(f.path)))) fail('type');
    pages.push('index.html');
    list.push({ path: 'index.html', blob: new Blob([blankPage(list)]) });
  }
  const page = pages.find(p => /^index\./i.test(baseName(p))) || pages[0];
  return { name: name || baseName(page), page, files: new Map(list.map(f => [f.path, typed(f.path, f.blob)])) };
}

export const fileFromText = (path, text) => new Blob([text], { type: typeOf(path) });

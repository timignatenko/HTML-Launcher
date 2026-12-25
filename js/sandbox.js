// This function never runs in the launcher. Its source is put into a sandboxed frame with no origin of its own,
// where it receives the project, prepares the environment and writes the page. From there it can only talk back
// through one message port, and app.js treats everything that comes through it as untrusted.
//
// It must stay self-contained: no imports, no outside names.

export function boot() {
  addEventListener('message', event => event.ports[0] && start(event.data, event.ports[0]), { once: true });
  parent.postMessage('html-launcher:ready', '*');

  function start({ page, html, texts, files, online, hash, base }, port) {
    const say = message => port.postMessage(message);
    const shell = base || new URL('.', document.baseURI).href;
    const site = new URL(shell).origin + '/';
    const home = page.replace(/[^/]*$/, '');
    const many = texts.size + files.size > 0;
    const urls = new Map();
    const modules = new Set();
    const inner = new Map(); // address of a nested frame -> page of the project

    // ---------- Paths ----------

    // "../img/a.png?v=2" -> "img/a.png", or '' if the project has no such file
    function find(ref, dir = home) {
      ref = String(ref).trim();
      if (ref.startsWith(shell)) ref = ref.slice(shell.length);
      else if (ref.startsWith(site)) ref = ref.slice(site.length - 1);
      if (!ref || /^(#|\/\/|[a-z][a-z0-9+.-]*:)/i.test(ref)) return '';
      let path = ref.replace(/[?#].*$/s, '');
      try { path = decodeURIComponent(path); } catch { /* a stray % sign */ }
      const out = path[0] === '/' ? [] : dir.split('/').filter(Boolean);
      for (const part of path.split('/')) {
        if (part === '..') out.pop();
        else if (part && part !== '.') out.push(part);
      }
      path = out.join('/').normalize('NFC');
      if (!path || /\/$/.test(ref)) path = [path && path + '/index.html', path + '/index.html', 'index.html'].find(has) || path;
      return has(path) ? path : '';
    }
    const has = path => path === page || texts.has(path) || files.has(path);
    const isPage = path => /\.x?html?$/i.test(path);

    function urlOf(path) {
      if (urls.has(path)) return urls.get(path);
      if (files.has(path)) {
        urls.set(path, URL.createObjectURL(files.get(path)));
      } else if (isPage(path)) {
        // A nested frame has an origin of its own and cannot read our blobs: it runs this same function and asks for the files
        const code = encodeURIComponent(`(${boot})()`);
        urls.set(path, URL.createObjectURL(new Blob([`<!doctype html><script src="data:text/javascript;charset=utf-8,${code}"><\/script>`], { type: 'text/html;charset=utf-8' })));
        inner.set(urls.get(path), path);
      } else {
        urls.set(path, ''); // breaks circular references
        const dir = path.replace(/[^/]*$/, '');
        const text = texts.get(path);
        const [body, type] = /\.css$/i.test(path) ? [css(text, dir), 'text/css'] : [js(text, dir), 'text/javascript'];
        urls.set(path, URL.createObjectURL(new Blob([body], { type: type + ';charset=utf-8' })));
      }
      return urls.get(path);
    }
    function link(ref, dir) {
      const path = find(ref, dir);
      const url = path && urlOf(path);
      return url ? url + (/#.*$/s.exec(ref)?.[0] || '') : '';
    }

    // ---------- Rewriting references between files of the project ----------

    function css(text, dir) {
      return !many ? text : text
        .replace(/@import\s+(["'])([^"'\n]{1,2000})\1/gi, (all, q, ref) => { const url = link(ref, dir); return url ? `@import url(${url})` : all; })
        .replace(/\burl\(\s*(["']?)([^"')\n]{1,2000})\1\s*\)/gi, (all, q, ref) => { const url = link(ref, dir); return url ? `url(${url})` : all; });
    }
    // import './x.js' cannot be resolved from a blob: address, so it becomes a name from the import map
    function js(text, dir) {
      return text.replace(/(\bfrom\s*|\bimport\s*\(?\s*)(["'])(\.{0,2}\/[^"'\n]{1,2000})\2/g, (all, head, q, ref) => {
        const path = find(ref, dir);
        if (!path) return all;
        modules.add(path);
        return `${head}${q}@project/${path.replace(/["'\\]/g, encodeURIComponent)}${q}`;
      });
    }
    function attributes(tag, dir) {
      if (!many) return tag;
      const name = /^<([a-z][\w-]*)/i.exec(tag)[1].toLowerCase();
      return tag.replace(/(\s)(src|href|xlink:href|poster|srcset|imagesrcset|style)(\s*=\s*)("[^"]*"|'[^']*'|[^\s"'>]+)/gi, (all, space, key, eq, value) => {
        const q = /^["']/.test(value) ? value[0] : '';
        const raw = q ? value.slice(1, -1) : value;
        key = key.toLowerCase();
        if (key === 'href' && /^(a|area|base)$/.test(name)) return all;
        if (key === 'style') return space + key + eq + q + css(raw, dir) + q;
        if (key.endsWith('srcset')) {
          return space + key + eq + q + raw.split(/,\s+|,(?=[^\s,]+\s)/).map(part => {
            const [ref, ...size] = part.trim().split(/\s+/);
            return [link(ref, dir) || ref, ...size].join(' ');
          }).join(', ') + q;
        }
        const url = link(raw.replace(/&amp;/g, '&'), dir);
        return url ? space + key + eq + (q || '"') + url + (q || '"') : all;
      });
    }
    // Error messages must point to the right line of the file, and each engine needs its own help with that:
    // Chrome counts from the start of a script, Safari hides errors of inline scripts here, Firefox counts one line more.
    const engine = /Chrome\//.test(navigator.userAgent) ? 'blink' : /AppleWebKit\//.test(navigator.userAgent) ? 'webkit' : 'gecko';
    const readsItself = /currentScript|outerHTML|XMLSerializer/.test(html);
    function traceable(open, type, body, line) {
      if (engine === 'gecko' || !body.trim()) return open + body;
      const code = '\n'.repeat(line) + body;
      if (engine === 'blink' || type === 'module' || readsItself) return open + code;
      const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript;charset=utf-8' }));
      return open.replace(/\s(async|defer)(\s*=\s*("[^"]*"|'[^']*'|[^\s"'>]+))?(?=[\s>])/gi, '').replace(/>$/, ` src="${url}">`);
    }
    // The end of a tag; quotes matter only after "="
    function tagEnd(text, from) {
      const mark = /=\s*(?:"[^"]*"|'[^']*')|>/g;
      mark.lastIndex = from;
      for (let found; (found = mark.exec(text));) if (found[0] === '>') return mark.lastIndex;
      return -1;
    }
    // One pass over the page. Everything that needs no change is copied as it is.
    function markup(text, dir) {
      let own = null, line = 0, counted = 0, done = 0, out = '';
      const next = /<(?:!--|([a-z][^\s/>]*))/gi;
      for (let found; (found = next.exec(text));) {
        const at = found.index;
        if (!found[1]) {
          const end = text.indexOf('-->', at + 2);
          if (end < 0) break;
          next.lastIndex = end + 3;
          continue;
        }
        const end = tagEnd(text, next.lastIndex);
        if (end < 0) break;
        const name = found[1].toLowerCase();
        let open = text.slice(at, end), stop = end;
        if (/^(script|style|textarea|title|xmp)$/.test(name)) {
          const close = new RegExp('</' + name, 'gi');
          close.lastIndex = end;
          stop = close.exec(text)?.index ?? -1;
          if (stop < 0) break;
          if (name === 'script') {
            for (let feed; (feed = text.indexOf('\n', counted)) !== -1 && feed < end; counted = feed + 1) line++;
            open = script(open, text.slice(end, stop), line);
          } else if (name === 'style') open += css(text.slice(end, stop), dir);
          else open += text.slice(end, stop);
        } else open = attributes(open, dir);
        out += text.slice(done, at) + open;
        done = next.lastIndex = stop;
      }
      text = out + text.slice(done);

      function script(open, body, line) {
        const type = /\stype\s*=\s*["']?([\w/-]+)/i.exec(open)?.[1].toLowerCase();
        if (type === 'importmap' && many && !own) {
          try { own = JSON.parse(body); } catch { return open + body; }
          return open + '\0map\0';
        }
        const head = attributes(open, dir);
        if (/\ssrc\s*=/i.test(open) || (type && type !== 'module' && !/^(text|application)\/(x-)?(java|ecma)script$/.test(type))) return head + body;
        return traceable(head, type, type === 'module' || /\bimport\s*\(/.test(body) ? js(body, dir) : body, line);
      }

      const map = own || {};
      const localize = list => { for (const [key, ref] of Object.entries(list || {})) if (typeof ref === 'string') list[key] = link(ref, dir) || ref; };
      localize(map.imports);
      Object.values(map.scopes || {}).forEach(localize);
      for (const path of modules) (map.imports ||= {})['@project/' + path.replace(/["'\\]/g, encodeURIComponent)] = urlOf(path); // the set grows while we walk it
      const json = JSON.stringify(map).replace(/</g, '\\u003c');
      if (own) return text.replace('\0map\0', () => json);
      if (!map.imports) return text;
      const at = /^\s*(?:<!--(?:(?!-->)[\s\S])*-->\s*)*<!doctype[^>]*>/i.exec(text)?.[0].length || 0;
      return text.slice(0, at) + `<script type="importmap">${json}<\/script>` + text.slice(at);
    }

    // ---------- What a page without an origin lacks ----------

    function storage() {
      const data = new Map();
      const api = {
        getItem: key => data.get(String(key)) ?? null,
        setItem: (key, value) => void data.set(String(key), String(value)),
        removeItem: key => void data.delete(String(key)),
        clear: () => data.clear(),
        key: i => [...data.keys()][i] ?? null,
      };
      return new Proxy(api, {
        get: (t, key) => key === 'length' ? data.size : key in t ? t[key] : data.get(key),
        set: (t, key, value) => (data.set(String(key), String(value)), true),
        has: (t, key) => key in t || data.has(key),
        deleteProperty: (t, key) => (data.delete(key), true),
        ownKeys: () => [...data.keys()],
        getOwnPropertyDescriptor: (t, key) => data.has(key) ? { value: data.get(key), writable: true, enumerable: true, configurable: true } : undefined,
      });
    }
    const define = (object, name, descriptor) => { try { Object.defineProperty(object, name, { configurable: true, ...descriptor }); } catch { /* keep the original */ } };

    function environment() {
      for (const name of ['localStorage', 'sessionStorage']) {
        try { if (window[name]) continue; } catch { /* no access: replace */ }
        define(window, name, { value: storage() });
      }
      const cookies = new Map();
      define(document, 'cookie', {
        get: () => [...cookies].map(([k, v]) => `${k}=${v}`).join('; '),
        set: text => {
          const [, key, value] = /^\s*([^=;]*)=?([^;]*)/.exec(text);
          if (/max-age\s*=\s*(0|-)/i.test(text)) cookies.delete(key.trim()); else cookies.set(key.trim(), value.trim());
        },
      });
      for (const name of ['pushState', 'replaceState']) {
        const original = history[name];
        define(history, name, { writable: true, value(state, title, url) { try { original.call(history, state, title, url); } catch { original.call(history, state, title); } } });
      }
      // Direct connections would walk around the network policy
      if (!online) for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection']) { try { delete window[name]; } catch { /* already absent */ } }
      if (many) { dynamicReferences(); serveNestedFrames(); }
    }

    // Files requested by scripts while the page works: fetch('data.json'), img.src = 'a.png', new Audio('b.mp3')
    function dynamicReferences() {
      const swap = ref => { try { return (typeof ref === 'string' || ref instanceof URL) && link(String(ref), home) || ref; } catch { return ref; } };
      const { fetch, Audio, Worker } = window;
      define(window, 'fetch', { writable: true, value: (input, init) => fetch(swap(input), init) });
      const open = XMLHttpRequest.prototype.open;
      XMLHttpRequest.prototype.open = function (method, url, ...rest) { return open.call(this, method, swap(url), ...rest); };
      define(window, 'Audio', { writable: true, value: function (src) { return src === undefined ? new Audio() : new Audio(swap(src)); } });
      if (Worker) define(window, 'Worker', { writable: true, value: class extends Worker { constructor(url, options) { super(swap(url), options); } } });
      for (const [type, key] of [['Image', 'src'], ['Media', 'src'], ['Source', 'src'], ['Script', 'src'], ['Link', 'href'], ['IFrame', 'src'], ['Video', 'poster']]) {
        const proto = window[`HTML${type}Element`]?.prototype;
        const old = proto && Object.getOwnPropertyDescriptor(proto, key);
        if (old?.set) define(proto, key, { enumerable: true, get: old.get, set(value) { old.set.call(this, swap(value)); } });
      }
      const setAttribute = Element.prototype.setAttribute;
      Element.prototype.setAttribute = function (name, value) {
        return setAttribute.call(this, name, /^(src|poster)$/i.test(name) || (/href$/i.test(name) && !/^(a|area)$/i.test(this.localName)) ? swap(value) : value);
      };
      new MutationObserver(records => {
        for (const { addedNodes } of records) for (const node of addedNodes) {
          if (node.nodeType !== 1) continue;
          for (const el of [node, ...node.querySelectorAll('[src],[poster],[style*="url("]')]) {
            for (const key of ['src', 'poster']) {
              const ref = el.getAttribute(key), url = ref && link(ref, home);
              if (url) setAttribute.call(el, key, url);
            }
            const style = el.getAttribute('style');
            if (style?.includes('url(')) { const next = css(style, home); if (next !== style) setAttribute.call(el, 'style', next); }
          }
        }
      }).observe(document, { childList: true, subtree: true });
    }

    // ---------- Reports to the launcher ----------

    let windowStart = 0, spent = 0;
    function log(level, values, line, file) {
      const now = performance.now();
      if (now - windowStart > 1000) { windowStart = now; spent = 0; }
      if (++spent > 60) return; // a page that logs on every frame must not flood the launcher
      const text = values.map(show).join(' ').slice(0, 2000);
      say({ log: level, text, line: line || 0, file: file || '' });
    }
    function show(value) {
      try {
        if (typeof value === 'string') return value;
        if (value instanceof Error) return `${value.name}: ${value.message}`;
        if (value instanceof Element) return `<${value.localName}${value.id ? '#' + value.id : ''}>`;
        if (typeof value === 'object' && value !== null) return JSON.stringify(value, (k, v) => typeof v === 'bigint' ? v + 'n' : v) ?? String(value);
        return String(value);
      } catch { return Object.prototype.toString.call(value); }
    }
    function unreachable(address) {
      let url;
      try { url = new URL(address, shell); } catch { return; }
      if (!/^(https?|wss?):$/.test(url.protocol)) return;
      if (url.origin + '/' !== site) return say({ host: url.host });
      const root = new URL('..', shell).pathname; // the launcher's own folder on the site
      let name = url.href.startsWith(shell) ? home + url.pathname.slice(new URL(shell).pathname.length)
        : url.pathname.startsWith(root) ? url.pathname.slice(root.length) : url.pathname.slice(1);
      try { name = decodeURIComponent(name); } catch { /* as is */ }
      if (name) say({ missing: name });
    }

    function reports() {
      for (const level of ['log', 'info', 'debug', 'warn', 'error']) {
        const original = console[level];
        console[level] = (...values) => { original.apply(console, values); log(level, values); };
      }
      addEventListener('error', event => {
        const el = event.target;
        if (el && el !== window && el.localName) {
          const address = el.currentSrc || el.src || el.href;
          if (typeof address === 'string' && address.startsWith(site)) unreachable(address);
        } else if (event.message) {
          const from = event.filename || '';
          const file = [...urls].find(([, url]) => url && url === from)?.[0] || '';
          const inline = !file && from.startsWith('about:');
          log('error', [event.message.replace(/^Uncaught /, '')], inline ? (engine === 'gecko' ? event.lineno - 1 : engine === 'webkit' ? event.lineno : 0) : event.lineno, file);
        }
      }, true);
      addEventListener('unhandledrejection', event => log('error', [event.reason]));
      addEventListener('securitypolicyviolation', event => unreachable(event.blockedURI));
      addEventListener('keydown', event => { if (event.key === 'Escape' && !event.defaultPrevented) say({ escape: true }); });
      addEventListener('click', onClick);
    }

    function serveNestedFrames() {
      addEventListener('message', event => {
        if (event.data !== 'html-launcher:ready') return;
        const frame = [...document.querySelectorAll('iframe')].find(el => el.contentWindow === event.source);
        const path = inner.get(frame?.src);
        if (!path) return;
        event.stopImmediatePropagation();
        const channel = new MessageChannel();
        channel.port1.onmessage = ({ data }) => { if (data?.open) { if (has(data.open)) frame.src = urlOf(data.open); } else say(data); };
        const rest = new Map(texts);
        rest.set(page, html);
        rest.delete(path);
        frame.contentWindow.postMessage({ page: path, html: path === page ? html : texts.get(path), texts: rest, files, online, hash: '', base: shell }, '*', [channel.port2]);
      });
    }

    // Links: the frame itself has nowhere to go, so the launcher opens other pages of the project
    function onClick(event) {
      const a = event.composedPath().find(n => /^(a|area)$/i.test(n.localName) && n.hasAttribute?.('href'));
      if (event.defaultPrevented || !a || event.button) return;
      const ref = a.getAttribute('href').trim();
      if (/^(javascript|blob|data|mailto|tel|sms):/i.test(ref)) return;
      if (ref[0] === '#') {
        event.preventDefault();
        if (location.hash !== ref) location.hash = ref;
        let id = ref.slice(1);
        try { id = decodeURIComponent(id); } catch { /* as is */ }
        if (!id || id === 'top') return scrollTo(0, 0);
        return (document.getElementById(id) || document.getElementsByName(id)[0])?.scrollIntoView();
      }
      const path = find(ref);
      if (path && isPage(path)) { event.preventDefault(); return say({ open: path, hash: /#.*$/s.exec(ref)?.[0] || '' }); }
      if (path) { a.href = urlOf(path); a.download ||= path.replace(/^.*\//, ''); return; }
      let url;
      try { url = new URL(ref, shell); } catch { return; }
      if (online && url.origin + '/' !== site) { a.target = '_blank'; a.rel = 'noopener noreferrer'; return; }
      event.preventDefault();
      unreachable(url.href);
    }

    // ---------- Write the page ----------

    const text = markup(html, home);
    document.open();
    environment();
    reports();
    document.write(text);
    document.close();
    if (hash) location.hash = hash;
  }
}

'use strict';
// A small XML reader (enough for editor project files) and escaping helpers.

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function unesc(s) {
  return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d))).replace(/&amp;/g, '&');
}

/** Parses XML into { name, attrs, children, text } nodes. */
function parseXml(src) {
  const root = { name: '#root', attrs: {}, children: [], text: '' };
  const stack = [root];
  const re = /<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<\?[\s\S]*?\?>|<![^>]*>|<\/([^\s>]+)\s*>|<([^\s/>]+)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
  let m;
  while ((m = re.exec(src))) {
    const top = stack[stack.length - 1];
    if (m[1] != null) top.text += m[1];
    else if (m[2]) { if (stack.length > 1) stack.pop(); }
    else if (m[3]) {
      const node = { name: m[3], attrs: {}, children: [], text: '' };
      const ar = /([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
      let a;
      while ((a = ar.exec(m[4] || ''))) node.attrs[a[1]] = unesc(a[2] != null ? a[2] : a[3]);
      top.children.push(node);
      if (!m[5]) stack.push(node);
    } else if (m[6] && m[6].trim()) top.text += unesc(m[6].trim());
  }
  return root;
}

const child = (n, name) => (n ? n.children.find((c) => c.name === name) : undefined);
const children = (n, name) => (n ? n.children.filter((c) => c.name === name) : []);
const text = (n, name) => { const c = child(n, name); return c ? c.text : null; };
function* walk(n) { for (const c of n.children) { yield c; yield* walk(c); } }

/** Turns a local path into the file URL editors expect. */
function fileUrl(p, style) {
  let s = String(p).replace(/\\/g, '/');
  const parts = s.split('/').map((seg) => encodeURIComponent(seg).replace(/%3A/g, '%3a'));
  s = parts.join('/');
  if (!s.startsWith('/')) s = '/' + s;         // C:/x -> /C%3a/x
  return style === 'fcpx' ? 'file://' + s.replace(/%3a/g, ':') : 'file://localhost' + s;
}

function urlToPath(u) {
  let s = String(u).replace(/^file:\/\/(localhost)?/i, '');
  try { s = decodeURIComponent(s); } catch (_) { /* keep as is */ }
  return s.replace(/^\/([A-Za-z]:)/, '$1');
}

module.exports = { esc, parseXml, child, children, text, walk, fileUrl, urlToPath };

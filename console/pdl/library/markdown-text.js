/* The console and document tools share the Markdown grammar. Console link and identity decorations are supplied by the caller. */
'use strict';
function mdEscape(text) {
  return text.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
}
function mdUnesc(x) { return String(x).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&'); }
/* Canonical bare links shared by console and document viewer:
   #chat-<topic>[/<msg>][?<k>=<v>], #member-<id>[?edit], #<route>[/<item>], res:<kind>/<owner>/<path>, and http(s)://...
   What is kept on another host starts with its protocol and owner instead: share:<owner>/topic/<topic>[/<path>]. */
const MD_AWAY = '[a-z][a-z0-9]{0,15}:[a-z0-9]{1,32}/(?=[a-z][a-z0-9_-]*/[a-z]+_)';
const MD_BARE_LINK_SOURCE = '(?<![A-Za-z0-9_/#])#(?:chat-[A-Za-z0-9_-]+(?:/[A-Za-z0-9_-]+)?(?:\\?[A-Za-z][\\w-]*=[\\w.%~-]+)?|member-[A-Za-z0-9_-]+(?:\\?edit)?|[a-z][a-z0-9_-]*(?:/[A-Za-z0-9_%~.-]+)?)|(?<![A-Za-z0-9_/:])(?:https?://|res:[a-z][a-z0-9_-]*/|' + MD_AWAY + ')(?:&amp;|(?!&(?:lt|gt|quot);)[^\\s\\u0000<>"`「」『』（）【】《》，。、；：！？“”‘’])+';
const MD_CODE_SPAN_SOURCE = '(?<!`)(?<ticks>`+)(?!`)(?<code>[^\\n]+?)(?<!`)\\k<ticks>(?!`)';
const MD_WHOLE_BARE_LINK = new RegExp('^(?:' + MD_BARE_LINK_SOURCE + ')$', 'u');
function mdCodeAddress(text) {
  return /^(?:#|res:|[a-z][a-z0-9]*:[a-z0-9]+\/)/.test(text) && !/\s|%(?![0-9a-f]{2})/i.test(text) && MD_WHOLE_BARE_LINK.test(text);
}
const MD_URL_NON_UNDER = '(?:&amp;|(?!&(?:lt|gt|quot);)[^\\s\\u0000<>"`「」『』（）【】《》，。、；：！？“”‘’_])';
const MD_UNDER_PUNCT_END = '(?:$|[\\s\\u0000*)\\]}\'"「」『』（）【】《》，。、；：！？“”‘’]|[.,;:!?](?=$|[\\s\\u0000*)\\]}\'"「」『』（）【】《》，。、；：！？“”‘’]))';
const MD_UNDER_HEAD = '(?:https?://|res:[a-z][a-z0-9_-]*/|' + MD_AWAY + '|#(?:chat-|member-|[a-z][a-z0-9_-]*/))';
const MD_UNDER_URL = '(?=(?<underUrl>' + MD_UNDER_HEAD + '(?:' + MD_URL_NON_UNDER + '|_(?!_*' + MD_UNDER_PUNCT_END + '))+))\\k<underUrl>';
const MD_EMPHASIS_SOURCE = [
  '(?<star>\\*{2,3})(?=[^\\s*])(?<starBody>.+?)(?<=[^\\s*])\\k<star>',
  '(?<![\\w*])(?<emStar>\\*)(?=[^\\s*])(?<emStarBody>.+?)(?<=[^\\s*])\\*(?![\\w*])',
  '(?<![\\p{L}\\p{N}_])(?<underAddr>_{1,3})(?=' + MD_UNDER_HEAD + ')(?<underAddrBody>' + MD_UNDER_URL + ')\\k<underAddr>(?![\\p{L}\\p{N}_])',
  '(?<!\\w)(?<under>_{1,3})(?=[^\\s_])(?!(?:' + MD_UNDER_HEAD + '))(?<underBody>(?:' + MD_UNDER_URL + '|(?!' + MD_UNDER_HEAD + ').)+?)(?<=[^\\s_])\\k<under>(?!\\w)',
].join('|');
const MD_INLINE_TOKEN_SOURCE = [
  '\u0000(?<ph>\\d+)\u0000',
  '(?<bare>' + MD_BARE_LINK_SOURCE + ')',
  MD_EMPHASIS_SOURCE,
].join('|');

function mdBareAnchorAllowed(href, isPageRoute, isItemRoute) {
  const addr = String(href || '').slice(1);
  if (/^chat-[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)?(?:\?[A-Za-z][\w-]*=[\w.%~-]+)?$/.test(addr)) return true;
  if (/^member-[A-Za-z0-9_-]+(?:\?edit)?$/.test(addr)) return true;
  const item = /^([a-z][a-z0-9_-]*)\/([^/?#\s]+)$/.exec(addr);
  if (item) return !!(isItemRoute && isItemRoute(item[1]));
  return /^[a-z][a-z0-9_-]*$/.test(addr) && !!(isPageRoute && isPageRoute(addr));
}

function mdTrimBareLink(raw) {
  let value = raw;
  while (value.length) {
    const last = value[value.length - 1];
    if (last === ';' && value.endsWith('&amp;')) break;
    if (/[.,;:!?'"*~]/.test(last)) { value = value.slice(0, -1); continue; }
    if (last === ')' || last === ']' || last === '}') {
      const open = last === ')' ? '(' : last === ']' ? '[' : '{';
      let opens = 0, closes = 0;
      for (let i = 0; i < value.length; i++) {
        if (value[i] === open) opens++;
        else if (value[i] === last) closes++;
      }
      if (closes > opens) { value = value.slice(0, -1); continue; }
    }
    break;
  }
  return value;
}

/* Built-in canonical resource URI kinds and shared builder from /api/console/pdl fragments. */
const MD_BUILTIN_RESOURCE_KINDS = {
  topic: { owner: 'topic', lineSuffix: true, label: 'path' },
  ref: { owner: 'active', lineSuffix: true, label: 'path' },
  work: { owner: 'topic', singleSegment: true, label: 'address' },
};
function mdBuildResourceKinds(index, activeTopicId) {
  const kinds = new Map();
  const add = function (name, spec, plugin) {
    if (!/^[a-z][a-z0-9_-]*$/.test(name) || !spec || typeof spec !== 'object') return;
    if (kinds.has(name)) return;
    const ownerMode = spec.owner === 'active' ? 'active' : 'topic';
    const labelMode = spec.label === 'address' ? 'address' : 'path';
    kinds.set(name, {
      plugin: plugin || null,
      owner: ownerMode,
      lineSuffix: !!spec.lineSuffix,
      singleSegment: !!spec.singleSegment,
      labelMode: labelMode,
      topicId: function (owner) { return ownerMode === 'active' ? (activeTopicId ? activeTopicId() : '') : owner; },
      label: function (path, line) { return labelMode === 'address' ? '' : path + line; },
    });
  };
  Object.entries(MD_BUILTIN_RESOURCE_KINDS).forEach(function ([name, spec]) { add(name, spec, null); });
  Object.entries(index || {}).forEach(function ([pk, frag]) {
    Object.entries(frag?.resources || {}).forEach(function ([name, spec]) { add(name, spec, pk); });
  });
  return kinds;
}

/* The kind of resource an address leads to, '' for an address that is of none. */
function mdResourceKind(address) { return /^(?:res:|[a-z][a-z0-9]*:[a-z0-9]+\/)([a-z][a-z0-9_-]*)\//.exec(String(address || ''))?.[1] || ''; }

/* Parse canonical resource URIs (res:<kind>/<owner>/<path>) through caller-provided kind handlers. Those of another host have
   its protocol and owner for `res:`, and so has the id of the topic or directory they are in. */
function mdParseResourceUri(href, kinds) {
  const head = /^(res:|[a-z][a-z0-9]{0,15}:[a-z0-9]{1,32}\/)([a-z][a-z0-9_-]*)\/([\w-]+)\/(.+)$/.exec(href);
  if (!head) return null;
  const kind = head[2], handler = kinds && kinds.get(kind);
  if (!handler) return null;
  const owner = head[1] === 'res:' ? head[3] : head[1] + (handler.owner === 'active' ? kind : 'topic') + '/' + head[3];
  const line = handler.lineSuffix ? /(?:#L\d+(?:-L?\d+)?|:\d+(?:-\d+)?)$/.exec(head[4])?.[0] || '' : '';
  const tail = line ? head[4].slice(0, -line.length) : head[4];
  const rest = tail.split('/');
  if (!rest.length || (handler.singleSegment && rest.length !== 1)) return null;
  let decoded;
  try {
    decoded = rest.map(decodeURIComponent);
    if (decoded.some(function (part) { return !part || /[/\\\0]/.test(part) || part === '.' || part === '..'; })) return null;
  } catch (e) { return null; }
  const path = decoded.join('/');
  const topicId = handler.topicId(owner);
  return {
    kind: kind,
    owner: owner,
    topicId: topicId,
    path: path,
    label: handler.label ? handler.label(path, line, owner) : '',
    labelMode: handler.labelMode || 'path',
    plugin: handler.plugin || null,
    resource: [head[1] + kind, head[3]].concat(decoded.map(encodeURIComponent)).join('/'),
  };
}

function mdInlineFormat(s, ph, keep, render, state) {
  const expand = function (x) { return x.replace(/\u0000(\d+)\u0000/g, function (_, idx) { return keep[+idx]; }); };
  const rx = new RegExp(MD_INLINE_TOKEN_SOURCE, 'gu');
  return s.replace(rx, function (match) {
    const groups = arguments[arguments.length - 1];
    if (groups.ph !== undefined) {
      const html = keep[+groups.ph] || '';
      if (/^<(?:a|button)\b[^>]*>$/i.test(html)) state.depth++;
      else if (/^<\/(?:a|button)>$/i.test(html) && state.depth > 0) state.depth--;
      const address = state.depth === 0 && state.codeAddresses.get(match);
      if (address) {
        const link = render(address, address, ph, keep, true);
        if (link) return ph(expand(link));
      }
      return match;
    }
    if (groups.bare !== undefined) {
      if (state.depth > 0) return match;
      const addr = mdTrimBareLink(groups.bare);
      if (!addr) return match;
      const link = render(addr, addr, ph, keep, true);
      if (!link) return match;
      return ph(expand(link)) + groups.bare.slice(addr.length);
    }
    const marker = groups.star || groups.emStar || groups.underAddr || groups.under;
    const body = mdInlineFormat(groups.starBody ?? groups.emStarBody ?? groups.underAddrBody ?? groups.underBody, ph, keep, render, state);
    if (marker.length === 1) return '<i>' + body + '</i>';
    if (marker.length === 2) return '<b>' + body + '</b>';
    return '<b><i>' + body + '</i></b>';
  });
}

function mdTextInline(t, options, tokens) {
  const keep = [], ph = function (x) { keep.push(x); return '\u0000' + (keep.length - 1) + '\u0000'; };
  const codeAddresses = new Map();
  let s = mdEscape(t.replace(tokens?.pattern || new RegExp(MD_CODE_SPAN_SOURCE, 'g'), function (mark, ...args) {
    const { code } = args[args.length - 1];
    if (code !== undefined) {
      const literal = mdEscape(code);
      const token = ph(options.code?.(literal) || '<code>' + literal + '</code>');
      if (mdCodeAddress(code)) codeAddresses.set(token, literal);
      return token;
    }
    return ph(tokens.render(mark));
  }));
  if (options.rich) s = s.replace(/(^|[^\w$])\$([^\s$](?:[^$]*?[^\s$])?)\$(?![\w$])/g, function (m, p, c) { return p + ph(options.rich('math', mdUnesc(c), true)); });   /* 行内公式 $…$（不跨行；$5 这类价格不是公式：结尾不能紧跟空格或字母） */
  const linkRender = options.link || mdWebLink;
  s = mdTextLinks(s, ph, keep, linkRender);
  s = mdInlineFormat(s, ph, keep, linkRender, { depth: 0, codeAddresses });
  if (options.decorate) s = options.decorate(s);
  return s.replace(/\u0000(\d+)\u0000/g, function (m, i) { return keep[+i]; });
}
function mdTextLinks(s, ph, keep, render) {
  let out = '', i = 0;
  while (i < s.length) {
    const a = s.indexOf('[', i); if (a < 0) break;
    const b = s.indexOf('](', a); if (b < 0) break;
    const tx = s.slice(a + 1, b);
    if (tx.indexOf('[') >= 0 || tx.indexOf('\n') >= 0 || !tx) { out += s.slice(i, a + 1); i = a + 1; continue; }
    let d = 1, j = b + 2, url = null;
    if (s.startsWith('&lt;', b + 2)) {
      /* CommonMark 的尖括号目标：路径里可以有空格和括号，还可以带 :行号（正文已经过 h()，尖括号是 &lt;…&gt;） */
      const end = s.indexOf('&gt;', b + 2);
      if (end > b + 2 && s[end + 4] === ')') { url = s.slice(b + 6, end); j = end + 5; }
    } else {
      for (; j < s.length && d; j++) { const c = s[j]; if (c === '(') d++; else if (c === ')') d--; else if (c === ' ' || c === '\n') break; }
      url = d ? null : s.slice(b + 2, j - 1);
    }
    const link = url && render(url, tx, ph, keep);
    if (!link) { out += s.slice(i, a + 1); i = a + 1; continue; }
    out += s.slice(i, a) + link;
    i = j;
  }
  return out + s.slice(i);
}
function mdWebLink(url, label, protect) {
  if (!/^https?:\/\//i.test(url) || !URL.parse(mdUnesc(url))) return '';
  return protect('<a href="' + url + '" target="_blank" rel="noopener noreferrer">') + label + protect('</a>');
}

function renderMarkdownText(src, options = {}) {
  let fm = '', body = String(src ?? '').replace(/\r\n?/g, '\n').replace(/\u0000/g, '\ufffd');
  if (!body.trim()) return '';   /* 没有正文就什么都不画（调用方据此不画空的正文块） */
  /* Literal links share the inline code pass so the earlier token wins. Link labels can contain Markdown punctuation. */
  const links = options.tokens;
  const tokens = links && { pattern: new RegExp(MD_CODE_SPAN_SOURCE + '|' + links.pattern, 'g'), render: links.render };
  const inline = (text) => mdTextInline(text, options, tokens);
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(body);
  if (m) { fm = '<pre class="cap-fm mono">' + mdEscape(m[1]) + '</pre>'; body = body.slice(m[0].length); }
  const out = []; let list = null, ord = false, code = null, table = null, math = null;
  const flush = function () {
    if (list) { out.push((ord ? '<ol>' : '<ul>') + list.join('') + (ord ? '</ol>' : '</ul>')); list = null; }
    if (!table) return;
    const rows = table.filter((row) => !/^\s*\|?\s*:?-{2,}/.test(row));
    const cells = (row, tag) => row.replace(/^\s*\|/, '').replace(/\|\s*$/, '').split('|')
      .map((cell) => '<' + tag + '>' + inline(cell.trim()) + '</' + tag + '>').join('');
    if (rows.length) out.push('<div class="md-table"><table><thead><tr>' + cells(rows[0], 'th') + '</tr></thead><tbody>' +
      rows.slice(1).map((row) => '<tr>' + cells(row, 'td') + '</tr>').join('') + '</tbody></table></div>');
    else out.push(...table.map((line) => '<p>' + inline(line) + '</p>'));
    table = null;
  };
  const codeBlock = (source, lang) => {
    const html = lang ? mdCode(source, lang) : mdEscape(source);
    return options.codeBlock ? options.codeBlock(html, lang, source) : '<pre><code>' + html + '</code></pre>';
  };
  body.split('\n').forEach(function (line) {
    if (math) { if (/^\s*\$\$\s*$/.test(line)) { out.push(options.rich('math', math.join('\n'))); math = null; } else math.push(line); return; }
    if (code) {
      const close = /^\s*(`{3,})\s*$/.exec(line);
      if (close && close[1].length >= code.fence) {
        const source = code.join('\n');
        out.push(code.lang === 'mermaid' && options.rich ? options.rich('mermaid', source) : codeBlock(source, code.lang));
        code = null;
      } else code.push(line);
      return;
    }
    const open = /^\s*(`{3,})([^`]*)$/.exec(line);
    if (open) { flush(); code = []; code.fence = open[1].length; code.lang = open[2].trim(); return; }
    const formula = options.rich && /^\s*\$\$(?:(.+?)\$\$)?\s*$/.exec(line);
    if (formula) {
      flush();
      if (formula[1] === undefined) math = [];
      else out.push(options.rich('math', formula[1].trim()));
      return;
    }
    if (/^\s*\|.*\|\s*$/.test(line)) { if (list) { const t = table; table = null; flush(); table = t; } table = table || []; table.push(line); return; }
    const li = /^\s*(-|\*|\d+\.) (.*)$/.exec(line);
    if (li) { if (table) flush(); const o = /\d/.test(li[1]); if (list && o !== ord) flush(); ord = o; list = list || []; list.push('<li>' + inline(li[2]) + '</li>'); return; }
    flush();
    if (/^#{1,6} /.test(line)) out.push('<h4>' + inline(line.replace(/^#+ /, '')) + '</h4>');
    else if (/^\s*> ?/.test(line)) out.push('<blockquote>' + inline(line.replace(/^\s*> ?/, '')) + '</blockquote>');
    else if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) out.push('<div class="divider" role="separator"></div>');
    else if (line.trim()) out.push('<p>' + inline(line) + '</p>');
  });
  if (code) out.push(codeBlock(code.join('\n'), ''));
  if (math) out.push(options.rich('math', math.join('\n')));
  flush();
  return fm + '<div class="md">' + out.join('') + '</div>';
}

/* 代码块的轻量高亮（只认注释、字符串、关键字；CSS 认属性名），只在写了语言的代码块里用 */
const MD_KW = /\b(export|function|const|let|var|return|import|from|if|else|for|while|class|new|async|await|type|interface)\b/g;
function mdCode(src, lang) {
  if (!lang) return mdEscape(src);
  const keep = [], ph = function (cls, x) { keep.push('<span class="' + cls + '">' + x + '</span>'); return '\u0000' + (keep.length - 1) + '\u0000'; };
  let s = mdEscape(src).replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, function (m) { return ph('c', m); }).replace(/&#39;[^\n]*?&#39;|&quot;[^\n]*?&quot;|'[^'\n]*'/g, function (m) { return ph('s', m); });
  s = lang === 'css' ? s.replace(/(^|\n)(\s+)([\w-]+)(?=:)/g, function (m, a, b, c) { return a + b + ph('k', c); }) : s.replace(MD_KW, function (m) { return ph('k', m); });
  return s.replace(/\u0000(\d+)\u0000/g, function (m, i) { return keep[+i]; });
}

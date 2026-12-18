/* 边界：一个含义一个组件、不为接口定制、不按位置推导样式 */
/* Markdown 正文：行内与块的渲染、链接、引用标记、批注 */
'use strict';
const MD_MENTION_SPAN = /(<span class="mention"(?: style="[^"]*")?>[^<]*<\/span>)/g;
/* Keep leading mentions at full emphasis and deemphasize mentions inside generated prose. */
function mdPassiveMentions(html, leadingEnd) {
  if (!html.includes('class="mention"')) return html;
  return html.replace(/<(p|li|blockquote|h4|th|td)>([\s\S]*?)<\/\1>/g, function (block, tag, body) {
    const parts = body.split(MD_MENTION_SPAN);
    if (parts.length === 1) return block;
    // A Markdown link opens with "[". Other inline markup starts prose.
    const line = parts.map(function (part, i) {
      const raw = i % 2 ? part.slice(part.indexOf('>') + 1, part.lastIndexOf('</span>')) : part.replace(/<(?:a|button)\b[^>]*>/g, '[');
      return mdUnesc(raw).toLowerCase();
    });
    const end = tag === 'p' || tag === 'li' || tag === 'blockquote' ? leadingEnd(line.join('')) : 0;
    let at = 0;
    const styled = parts.map(function (part, i) {
      const passive = i % 2 && at >= end;
      at += line[i].length;
      return passive ? part.replace('class="mention"', 'class="mention hl-mention-pass"') : part;
    }).join('');
    return '<' + tag + '>' + styled + '</' + tag + '>';
  });
}
function mdRef(ref, fileOk) {
  const u = mdUnesc(ref), target = mdLinkTarget(u), r = MD_REF.resolve ? MD_REF.resolve(u, target) : null;
  if (!r) return '';
  if (r.file) return fileOk ? '<button type="button" class="pdl-inline-link mono" data-act="fileOpen" data-v="' + h(r.file.v) + '" data-tip="' + h(r.file.v) + '"><code>' + ref + '</code></button>' : '';
  return refChip(r);
}   /* 链接的种类由 Markdown 组件认（mdLinkTarget）；文件只认 resolve 返回的 file，行内代码才画 */
function refChip(r) {
  const t = PDL_FRAGS.refChip, act = pv(t.act, r, r);
  return '<button type="button" class="ref-chip"' + toneAttr(pv(t.tone, r, r)) + (act ? ' data-act="' + act + '"' + argAttrs(pvDeep(t.args, r, r)) : ' disabled') + ' data-tip="' + pvText(t.tip, r, r) + '">' + icon(pv(t.icon, r, r), 13) + '<span class="ref-n">' + pvParts(t.name, r, r) + '</span></button>';
}
function mdMentions(s) {
  if (s.includes('@')) {
    const names = WHO_DATA.members().map(function (m) { return m.handle; }).filter(Boolean).sort(function (a, b) { return b.length - a.length; });
    if (names.length) {
      const aliases = names.map(function (name) { return h(name).replace(/[.*+?^$(){}|[\]\\]/g, '\\$&'); });
      const at = new RegExp('(?<![\\w@])(?:' + aliases.join('|') + ')(?![\\w-])', 'gi');
      s = s.replace(at, function (handle) {
        const w = WHO_DATA.handleWho(mdUnesc(handle)), c = w && whoInfo(w).color;
        return w ? '<span class="mention"' + (c ? ' style="--mention-c:' + c + '"' : '') + '>' + handle + '</span>' : handle;
      });
    }
  }
  return s;
}
/* 链接 [文字](地址)：地址按括号配对扫描（路径里可以有括号，可以带 :行号）。
   http(s) 在外部打开；thread:id 和控制台自己的对话地址 /thread/id（?message= 带上消息就跳到那条，&block= 再落到消息里的那张卡片）跳到对话；
   file:路径、绝对 / 相对路径（/ ./ ../ ~/ 或带扩展名）打开文件预览；其它保持原文 */
function mdLinkTarget(u) {
  if (u.startsWith('#') && u.length > 1) return { k: 'anchor', v: u };
  const m = /^(file|thread):(.+)$/.exec(u);
  if (m) return { k: m[1], v: m[2] };
  if (/^\/thread\/[^/?#]+\/?([?#]|$)/.test(u)) { const a = new URL(u, 'https://pdl.invalid'); return { k: 'thread', v: decodeURIComponent(a.pathname.split('/')[2]), mid: a.searchParams.get('message') || a.searchParams.get('messageId') || '', block: a.searchParams.get('block') || '' }; }
  if (/^https?:\/\//i.test(u) && URL.parse(u)) return { k: 'url', v: u };
  if (/^(\/|\.{1,2}\/|~\/)/.test(u) || /^[\p{L}\p{N}_.@%-]+(\/[\p{L}\p{N}_.@%()-]+)*\.\w+(:\d+(-\d+)?)?$/u.test(u)) return { k: 'file', v: u };
  return null;
}

function mdConsoleLink(url, tx, ph, keep, bare) {
  const t = mdLinkTarget(url.replace(/&amp;/g, '&'));
  if (!t) {
    const custom = MD_REF.link ? MD_REF.link(mdUnesc(url)) : null;
    if (!custom) return '';
    let label = tx;
    const rawUrl = mdUnesc(url);
    const plain = mdUnesc(tx.replace(/^\u0000(\d+)\u0000$/, (token, index) => /^<code>([\s\S]*)<\/code>$/.exec(keep[+index])?.[1] ?? token));
    const reference = MD_REF.label ? MD_REF.label(rawUrl, plain) : null;
    if (reference) label = ph('<span data-own="reference-label" data-reference-label="' + h(reference.address) + '">' + h(reference.text) + '</span>');
    else if (custom.label && plain.trim() === rawUrl) label = h(custom.label);
    const attrs = (custom.act ? actAttrs(custom.act, custom.args) : '') + (custom.tip ? ' data-tip="' + h(custom.tip) + '"' : '');
    return custom.href
      ? ph('<a class="pdl-inline-link" href="' + h(custom.href) + '"' + attrs + '>') + label + ph('</a>')
      : ph('<button type="button" class="pdl-inline-link"' + attrs + '>') + label + ph('</button>');
  }
  if (bare && t.k === 'anchor' && MD_REF.bareAnchor && !MD_REF.bareAnchor(mdUnesc(t.v))) return '';
  const chip = mdRef(url);
  if (chip) return ph(chip);
  let label = tx;
  if (MD_REF.label && (t.k === 'anchor' || t.k === 'url')) {
    const text = tx.replace(/^\u0000(\d+)\u0000$/, (token, index) => /^<code>([\s\S]*)<\/code>$/.exec(keep[+index])?.[1] ?? token);
    const reference = MD_REF.label(mdUnesc(url), mdUnesc(text));
    if (reference) label = ph('<span data-own="reference-label" data-reference-label="' + h(reference.address) + '">' + h(reference.text) + '</span>');
  }
  if (t.k === 'anchor') {
    const action = MD_REF.anchor && MD_REF.anchor(mdUnesc(t.v));
    const attrs = action ? actAttrs(action.act, action.args) + (action.tip ? ' data-tip="' + h(action.tip) + '"' : '') : '';
    return ph('<a class="pdl-inline-link" href="' + url + '"' + attrs + '>') + label + ph('</a>');
  }
  return t.k === 'url' ? ph('<a class="md-ext" href="' + url + '" target="_blank" rel="noopener noreferrer">') + label + ph('</a>')
    : ph(t.k === 'file' ? '<button type="button" class="pdl-inline-link" data-act="fileOpen" data-v="' + t.v + '" data-tip="' + t.v + '">' : t.mid ? '<button type="button" class="pdl-inline-link mono" data-act="msgJump"' + argAttrs(Object.assign({ t: t.v, mid: t.mid }, t.block ? { block: t.block } : {})) + '>' : '<button type="button" class="pdl-inline-link mono" data-act="thread" data-id="' + t.v + '">') + tx + ph('</button>');
}

/* 正文里的批注：文字范围和气泡共用一份声明，不改变原来的段落结构。 */
function annotationHtml(html, annotations, markdown) {
  if (!annotations.length) return html;
  const root = document.createElement('div'); root.innerHTML = html;
  annotations.forEach(function (a) {
    const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, { acceptNode: function (n) { return n.parentElement.closest('button') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT; } }), nodes = [];
    let n, text = '';
    while ((n = walk.nextNode())) { nodes.push({ node: n, from: text.length, to: text.length + n.length }); text += n.data; }
    const positions = []; let compact = '';
    for (let i = 0; i < text.length; i++) if (!/\s/.test(text[i])) { positions.push(i); compact += text[i]; }
    const quote = document.createElement('div'); quote.innerHTML = markdown ? mdLite(a.quote) : h(a.quote);
    const needle = quote.textContent.replace(/\s/g, ''), at = compact.indexOf(needle);
    if (at < 0) return;
    const from = positions[at], to = positions[at + needle.length - 1] + 1; let last;
    nodes.forEach(function (s) {
      if (s.to <= from || s.from >= to) return;
      const r = document.createRange(), mark = document.createElement('mark'); mark.className = 'annotation-quote';
      r.setStart(s.node, Math.max(0, from - s.from)); r.setEnd(s.node, Math.min(s.node.length, to - s.from)); r.surroundContents(mark); last = mark;
    });
    last.insertAdjacentHTML('afterend', btn(a.speaking ? tc('frame.speak') : a.label, { iconOnly: true, icon: 'chat', sm: true, cls: 'annotation-mark', data: a.open ? actAttrs(a.open.act, a.open.args) : '' }));
  });
  return root.innerHTML;
}
function mdCodeBlock(html) {
  return '<div class="md-code"><pre><code>' + html + '</code></pre>' +
    btn(tc('common.copy'), { iconOnly: true, icon: 'copy', sm: true, act: 'mdCodeCopy', cls: 'md-code-copy' }) + '</div>';
}
function mdLite(src, links) {
  return renderMarkdownText(src, {
    code: (literal) => mdRef(literal, true),
    codeBlock: mdCodeBlock,
    tokens: links && { pattern: links.pattern, render(mark) {
      const link = links.resolve(mark);
      return '<button type="button" class="pdl-inline-link"' + actAttrs(link.act, link.args) + '>' + h(link.text) + '</button>';
    } },
    rich: mdRich,
    link: mdConsoleLink,
    decorate: mdMentions,
  });
}
A.mdCodeCopy = function (d, el) {
  const code = el && el.closest && el.closest('.md-code')?.querySelector('pre > code');
  if (code) copyText(code.textContent, el);
};

/* 正文里的公式和 Mermaid 图（同一个正文组件）：组件只认语法；真正的绘制交给平台层 PLATFORM.richRender(kind, src, inline) → Promise<html>
   （网页版按需加载渲染库）。画好的结果按源文本缓存：重画时直接放进去，不闪；还没画好或画不了时显示源文本 */
const MD_RICH = {};
let MD_RICH_DARK = null;
function mdRichMode() { return typeof stIsDark === 'function' && stIsDark() ? 'dark' : 'light'; }
function mdRichKey(kind, src, inline, mode) { return kind + (kind === 'mermaid' ? ':' + (mode || mdRichMode()) : '') + (inline ? ':i:' : ':b:') + src; }
function mdRichSource(src, inline) { return inline ? '<code>' + h(src) + '</code>' : '<pre><code>' + h(src) + '</code></pre>'; }
function mdRich(kind, src, inline) {
  const k = mdRichKey(kind, src, inline), done = MD_RICH[k], tag = inline ? 'span' : 'div';
  return '<' + tag + ' class="md-rich" data-rich="' + kind + '"' + (inline ? ' data-inline' : '') + ' data-src="' + h(src) + '"' + (done ? ' data-done' : '') + '>' + (done || mdRichSource(src, inline)) + '</' + tag + '>';
}
function mdRichMount(el) {
  if (el.hasAttribute('data-done') || el.hasAttribute('data-busy')) return;
  const kind = el.dataset.rich, src = el.dataset.src, inline = el.hasAttribute('data-inline'), mode = mdRichMode(), k = mdRichKey(kind, src, inline, mode);
  if (MD_RICH[k]) {
    el.innerHTML = MD_RICH[k];
    el.setAttribute('data-done', '');
    return;
  }
  el.setAttribute('data-busy', '');
  settleHold(PLATFORM.richRender(kind, src, inline)).then(function (html) {
    MD_RICH[k] = html;
    if (kind === 'mermaid' && mdRichMode() !== mode) return;
    /* 重画会重置临时的 data-busy，结果仍按当前节点对应的公式或图更新。 */
    document.querySelectorAll('.md-rich:not([data-done])').forEach(function (x) {
      if (x.dataset.src !== src || x.dataset.rich !== kind || x.hasAttribute('data-inline') !== inline) return;
      x.innerHTML = html;
      x.removeAttribute('data-busy');
      x.setAttribute('data-done', '');
    });
  },
    function () { el.removeAttribute('data-busy'); el.setAttribute('data-done', ''); });   /* 画不了：留源文本 */
}
treeIn(function (ns) {   /* 进树就画（整页重画、只重画一条消息、弹窗局部更新都一样） */
  ns.forEach(function (n) { (n.matches('.md-rich') ? [n] : Array.prototype.slice.call(n.querySelectorAll('.md-rich'))).forEach(mdRichMount); });
});
if (typeof PDL_THEME_SYNC !== 'undefined') {
  PDL_THEME_SYNC.push(function () {
    const mode = mdRichMode();
    if (MD_RICH_DARK === mode) return;
    const had = MD_RICH_DARK !== null;
    MD_RICH_DARK = mode;
    if (!had || typeof document === 'undefined' || !document.querySelectorAll) return;
    document.querySelectorAll('.md-rich[data-rich="mermaid"]').forEach(function (el) {
      el.removeAttribute('data-done');
      el.removeAttribute('data-busy');
      mdRichMount(el);
    });
  });
}

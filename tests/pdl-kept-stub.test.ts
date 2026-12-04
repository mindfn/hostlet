import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createContext, Script } from 'node:vm';

const scripts = [
  'engine/i18n', 'engine/core', 'engine/proj', 'engine/frame', 'engine/units',
  'engine/pdl-view', 'engine/pdl', 'engine/tree', 'library/registry', 'library/fold',
  'library/format', 'library/icons', 'library/identity', 'library/buttons', 'library/inputs', 'library/feedback',
  'library/page', 'library/blocks', 'library/rows', 'library/stream',
].map((path) => new Script(readFileSync(new URL('../console/pdl/' + path + '.js', import.meta.url), 'utf8'), { filename: path + '.js' }));

function consolePatch() {
  const context = createContext({
    console: { error() {} }, window: { addEventListener() {} }, CSS: { escape: String },
    MutationObserver: class { observe() {} },
    ResizeObserver: class { observe() {} },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    document: {
      addEventListener() {}, getElementById() { return null; }, querySelector() { return null; }, querySelectorAll() { return []; },
      createElement() { return { content: { firstElementChild: null }, set innerHTML(_html: string) {} }; },
    },
  });
  for (const script of scripts) script.runInContext(context);
  return (source: string) => new Script(source).runInContext(context);
}

test('kept container stubs reuse live containers instead of hollowing them out', () => {
  const run = consolePatch();
  const result = JSON.parse(run(`JSON.stringify((() => {
    function make(tag, attrs, children) {
      const el = {
        nodeType: 1, tagName: tag, dataset: {}, attributes: [], childNodes: [], parentElement: null, id: '',
        style: { cursor: '', setProperty() {}, getPropertyValue() { return ''; } },
        hasAttribute(name) { return this.attributes.some(a => a.name === name); },
        getAttribute(name) { const a = this.attributes.find(a => a.name === name); return a ? a.value : null; },
        setAttribute(name, value) { const a = this.attributes.find(a => a.name === name); if (a) a.value = value; else this.attributes.push({ name, value }); },
        removeAttribute(name) { this.attributes = this.attributes.filter(a => a.name !== name); },
        matches() { return false; },
        isEqualNode() { return false; },
        insertBefore(node, cursor) {
          if (node.parentElement) node.remove();
          const at = cursor ? this.childNodes.indexOf(cursor) : this.childNodes.length;
          this.childNodes.splice(at < 0 ? this.childNodes.length : at, 0, node);
          node.parentElement = this;
          return node;
        },
        remove() {
          if (!this.parentElement) return;
          this.parentElement.childNodes = this.parentElement.childNodes.filter(n => n !== this);
          this.parentElement = null;
        },
      };
      Object.defineProperty(el, 'firstChild', { get() { return this.childNodes[0] || null; } });
      Object.entries(attrs).forEach(([name, value]) => el.setAttribute(name, value));
      if (attrs['data-c']) el.dataset.c = attrs['data-c'];
      if (attrs['data-lc']) el.dataset.lc = attrs['data-lc'];
      if (attrs['data-kept']) el.dataset.kept = attrs['data-kept'];
      (children || []).forEach(child => el.insertBefore(child, null));
      return el;
    }
    const check = (tag, key, attr) => {
      const child = make(tag, {}, []);
      const attrs = { class: 'main-col scroll' };
      attrs[attr] = 'main';
      const live = make(tag, attrs, [child]);
      const stub = make(tag, { ...attrs, 'data-kept': key + ':main' }, []);
      const patched = patchEl(live, stub);
      return { patched, kept: live.hasAttribute('data-kept'), children: live.childNodes.length, sameChild: live.childNodes[0] === child };
    };
    return { leaf: check('div', 'leaf', 'data-c'), cover: check('section', 'cover', 'data-lc') };
  })())`));
  const expected = { patched: true, kept: false, children: 1, sameChild: true };
  assert.deepEqual(result, { leaf: expected, cover: expected });
});

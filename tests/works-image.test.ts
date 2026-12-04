import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const html = readFileSync(new URL('../src/plugins/works/web/view.html', import.meta.url), 'utf8');
const start = html.indexOf('async function renderViewer(');
const render = html.slice(start, html.indexOf('\ntry {', start));

test('the image viewer sizes its zoom control from the decoded image', async () => {
  for (const [file, width, height] of [['icon.svg', 150, 150], ['tall.svg', 0, 150], ['landscape.png', 1440, 480]] as const) {
    const attributes = new Map<string, string>();
    const button = {
      getAttribute: attributes.get.bind(attributes),
      setAttribute: attributes.set.bind(attributes),
      onclick() {},
    };
    const image = {
      width: undefined, height: undefined, naturalWidth: 0, naturalHeight: 0,
      async decode() { this.naturalWidth = width; this.naturalHeight = height; },
    };
    await runInNewContext(render + '\nrenderViewer(view)', {
      view: { title: file, content: '/' + file, open: { renderer: 'image' } },
      stage: {}, $: () => ({}),
      element: (_parent: unknown, tag: string) => tag === 'button' ? button : image,
    });
    assert.deepEqual([image.width, image.height], width ? [width, undefined] : [undefined, height], file);
    assert.equal(attributes.get('aria-pressed'), 'false');
    button.onclick();
    assert.equal(attributes.get('aria-pressed'), 'true');
    button.onclick();
    assert.equal(attributes.get('aria-pressed'), 'false');
  }
});

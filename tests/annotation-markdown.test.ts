import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const script = readFileSync(new URL('../console/pdl/library/markdown-text.js', import.meta.url), 'utf8');
const render = (source: string) => runInNewContext(script + '\nrenderMarkdownText(source)', { source, URL }) as string;

test('annotation Markdown renders without the console and keeps literal HTML and unsafe links inert', () => {
  const output = render([
    '**Bold** and *italic* with `a < b`', 'Another line.', '',
    '- one', '- two', '1. three', '> a quotation', '',
    '[Reference](https://example.invalid/docs?a=1&b=2)',
    '[Unsafe](javascript:example)', '<script>example</script>', '<img src="example">',
    '```', 'const literal = "<tag>";', '```',
  ].join('\r\n'));
  assert.match(output, /<p><b>Bold<\/b> and <i>italic<\/i> with <code>a &lt; b<\/code><\/p><p>Another line\.<\/p>/);
  assert.match(output, /<ul><li>one<\/li><li>two<\/li><\/ul><ol><li>three<\/li><\/ol><blockquote>a quotation<\/blockquote>/);
  assert.match(output, /href="https:\/\/example\.invalid\/docs\?a=1&amp;b=2" target="_blank" rel="noopener noreferrer"/);
  assert.match(output, /\[Unsafe\]\(javascript:example\)/);
  assert.match(output, /&lt;script&gt;example&lt;\/script&gt;/);
  assert.match(output, /&lt;img src=&quot;example&quot;&gt;/);
  assert.match(output, /<pre><code>const literal = &quot;&lt;tag&gt;&quot;;<\/code><\/pre>/);
  assert.doesNotMatch(output, /<script\b|<img\b|href="javascript:/i);
});

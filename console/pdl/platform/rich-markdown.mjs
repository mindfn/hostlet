let katex, mermaid, diagramId = 0;

export async function renderRichMarkdown(kind, source, inline) {
  if (kind === 'math') {
    katex ??= import('https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/katex.mjs').then(({ default: library }) => library);
    // Native MathML uses the page's fonts and needs no KaTeX stylesheet.
    return (await katex).renderToString(source, { displayMode: !inline, throwOnError: true, output: 'mathml' });
  }
  mermaid ??= import('https://cdn.jsdelivr.net/npm/mermaid@11.4.1/dist/mermaid.esm.min.mjs').then(({ default: library }) => {
    const dark = getComputedStyle(document.documentElement).colorScheme === 'dark';
    library.initialize({ startOnLoad: false, suppressErrorRendering: true, theme: dark ? 'dark' : 'neutral' });
    return library;
  });
  const library = await mermaid;
  const { svg } = await library.render('md-mermaid-' + ++diagramId, source);
  return svg;
}

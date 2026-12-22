let katex, mermaid, mermaidTheme, diagramId = 0;

export async function renderRichMarkdown(kind, source, inline) {
  if (kind === 'math') {
    katex ??= import('https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/katex.mjs')
      .then(({ default: library }) => library)
      .catch((error) => { katex = undefined; throw error; });
    // Native MathML uses the page's fonts and needs no KaTeX stylesheet.
    return (await katex).renderToString(source, { displayMode: !inline, throwOnError: true, output: 'mathml' });
  }
  mermaid ??= import('https://cdn.jsdelivr.net/npm/mermaid@11.4.1/dist/mermaid.esm.min.mjs')
    .then(({ default: library }) => library)
    .catch((error) => { mermaid = undefined; throw error; });
  const library = await mermaid;
  const theme = getComputedStyle(document.documentElement).colorScheme === 'dark' ? 'dark' : 'neutral';
  if (mermaidTheme !== theme) {
    library.initialize({ startOnLoad: false, suppressErrorRendering: true, theme });
    mermaidTheme = theme;
  }
  const { svg } = await library.render('md-mermaid-' + ++diagramId, source);
  return svg;
}

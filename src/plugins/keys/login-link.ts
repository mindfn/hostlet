/** Native login commands print a plain URL or an OSC 8 hyperlink. Wait for its delimiter before opening it once. */
export function openLoginLink(endpoint: string, open: (url: string) => Promise<unknown>) {
  let opened = false;
  return (output: string) => {
    if (opened) return;
    for (const [text] of output.matchAll(/https:\/\/[^\s\x00-\x1f\x7f]+(?=[\s\x00-\x1f\x7f])/g)) {
      const url = URL.parse(text);
      if (url && !url.username && !url.password && url.origin + url.pathname === endpoint && url.search) {
        opened = true;
        return open(url.href);
      }
    }
  };
}

/* Trusted console plugins can attach tools and resolve references beside readable documents. */
function loadDocumentTool(description, revision) {
  const url = new URL(description.module, location.origin);
  if (url.origin !== location.origin) return;
  url.searchParams.set('revision', revision);
  return import(url.href);
}

export async function resolveDocumentReference(index, reference) {
  for (const { documentTools, revision } of Object.values(index)) {
    if (!documentTools?.references?.includes(reference.kind)) continue;
    const module = await loadDocumentTool(documentTools, revision);
    const resolved = await module?.resolveReference(reference);
    if (resolved) return resolved;
  }
}

export function documentRunAddress(topicId, { turnId }) {
  return '#' + webAddress(topicId) + '?turn=' + encodeURIComponent(turnId);
}

export function mountDocumentTools(container, adapter) {
  const attached = new Map();
  function remove(id, tool) {
    attached.delete(id);
    tool.controller.abort();
    tool.view?.dispose?.();
    tool.container.remove();
    if (tool.view) adapter.changed?.();
  }

  function sync(index) {
    for (const [id, tool] of attached) {
      if (index[id]?.revision !== tool.revision || !index[id].documentTools) remove(id, tool);
    }
    for (const [id, { revision, documentTools: description }] of Object.entries(index)) {
      if (!description || attached.has(id)) continue;
      const loaded = loadDocumentTool(description, revision);
      if (!loaded) continue;
      const child = document.createElement('div'), controller = new AbortController();
      const tool = { container: child, controller, revision, actions: description.actions };
      attached.set(id, tool);
      loaded.then(({ mount }) => {
        if (controller.signal.aborted) return;
        container.append(child);
        tool.view = mount(child, { ...adapter, signal: controller.signal });
        adapter.changed?.();
      }).catch((error) => {
        if (controller.signal.aborted) return;
        console.error('Could not mount document tools', id, error);
        remove(id, tool);
      });
    }
  }

  function actionFor(name) {
    return [...attached.values()].find((tool) => tool.actions.includes(name) && tool.view?.actions?.[name])?.view.actions[name];
  }
  return {
    go: adapter.go,
    sync,
    update() { for (const tool of attached.values()) tool.view?.update?.(); },
    has(name) { return !!actionFor(name); },
    run(name, value) { return actionFor(name)?.(value); },
    dispose() { for (const [id, tool] of attached) remove(id, tool); },
  };
}

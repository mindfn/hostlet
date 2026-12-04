'use strict';

const DOCUMENT_DRAFT_PREFIX = 'hostlet.documentDraft:';
const DOCUMENT_DRAFT_MEMORY = Symbol.for('hostlet.documentDrafts');
const documentDraftKey = (topic, resource) => DOCUMENT_DRAFT_PREFIX + JSON.stringify([topic, resource]);

function documentResourceAfterMove(address, { resource, nextResource }) {
  if (address === resource) return nextResource;
  if (address?.startsWith(resource + '/')) return nextResource + address.slice(resource.length);
}

/* The console and its viewers share one tab's drafts, even after an iframe has been removed. */
function documentDraftStore(owner) {
  const drafts = owner[DOCUMENT_DRAFT_MEMORY] ??= new Map();
  const storage = owner.sessionStorage;

  function read(key) {
    if (drafts.has(key)) return drafts.get(key);
    const draft = JSON.parse(storage.getItem(key));
    if (draft) drafts.set(key, draft);
    return draft;
  }
  function write(key, draft) {
    if (!draft) {
      drafts.delete(key);
      storage.removeItem(key);
      return true;
    }
    drafts.set(key, draft);
    try {
      storage.setItem(key, JSON.stringify(draft));
      return true;
    } catch (error) {
      if (error.name !== 'QuotaExceededError') throw error;
      storage.removeItem(key);
      return false;
    }
  }

  return {
    forDocument(topic, resource) {
      const key = documentDraftKey(topic, resource);
      return { key, read: () => read(key), write: (draft) => write(key, draft), persisted: () => storage.getItem(key) !== null };
    },
    move(change) {
      if (change.resource === change.nextResource) return;
      const keys = new Set(drafts.keys());
      for (let i = 0; i < storage.length; i++) {
        const key = storage.key(i);
        if (key?.startsWith(DOCUMENT_DRAFT_PREFIX)) keys.add(key);
      }
      for (const key of keys) {
        const [topic, address] = JSON.parse(key.slice(DOCUMENT_DRAFT_PREFIX.length));
        const next = documentResourceAfterMove(address, change);
        if (!next) continue;
        const draft = read(key);
        write(key, null);
        if (draft) write(documentDraftKey(topic, next), draft);
      }
    },
  };
}

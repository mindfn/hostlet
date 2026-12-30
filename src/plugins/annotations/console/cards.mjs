import { apiPath } from '/sdk-browser/api-path.mjs';
import { memberSelect } from '/pdl/library/member-select.mjs';
import { floatingWindow } from '/pdl/library/floating-window.mjs';

const labels = {
  zh: {
    title: '批注',
    search: '搜索批注', artifact: '产物', member: '成员', noMatches: '没有符合条件的批注',
    note: '整篇笔记', addNote: '写整篇笔记', noteBody: '笔记正文',
    comment: '批注', review: '审阅', kind: '类型', accept: '接受', reject: '拒绝',
    accepted: '已接受', rejected: '已拒绝', changed: '有更新',
    origin: '回看原文', unavailable: '原文已不可用', stale: '无法确认原位置',
    empty: '还没有批注', loading: '正在读取批注…', close: '关闭批注',
    reply: '回复', replyBody: '回复正文', create: '加批注', atPosition: '在当前位置加批注',
    body: '批注正文', save: '保存', cancel: '取消', link: '链接',
    recipient: '追问对象', pickRecipient: '选择成员',
    pending: '等待回复', running: '正在回复…', failed: '这次尝试失败', unwritten: '回合已结束，批注未更新', unreached: '未投到',
    retry: '重试', viewRun: '查看执行', edit: '编辑', editBody: '编辑批注条目', remove: '删除',
    edited: (name) => '由 ' + name + ' 编辑',
  },
  en: {
    title: 'Annotations',
    search: 'Search annotations', artifact: 'Artifact', member: 'Member', noMatches: 'No matching annotations',
    note: 'Document note', addNote: 'Add a document note', noteBody: 'Note body',
    comment: 'Annotation', review: 'Review', kind: 'Type', accept: 'Accept', reject: 'Reject',
    accepted: 'Accepted', rejected: 'Rejected', changed: 'Updated',
    origin: 'Go to source', unavailable: 'Source unavailable', stale: 'Original position could not be confirmed',
    empty: 'No annotations yet', loading: 'Loading annotations…', close: 'Close annotations',
    reply: 'Reply', replyBody: 'Reply body', create: 'Add annotation', atPosition: 'Annotate this position',
    body: 'Annotation body', save: 'Save', cancel: 'Cancel', link: 'Link',
    recipient: 'Ask whom', pickRecipient: 'Choose a member',
    pending: 'Waiting for a reply', running: 'Replying…', failed: 'This attempt failed', unwritten: 'Turn finished without a writeback', unreached: 'Not delivered',
    retry: 'Retry', viewRun: 'View execution', edit: 'Edit', editBody: 'Edit annotation entry', remove: 'Delete',
    edited: (name) => 'Edited by ' + name,
  },
};
export const words = (lang) => labels[lang?.startsWith('en') ? 'en' : 'zh'];

export function element(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text) node.textContent = text;
  return node;
}
export function button(text, action, cls) {
  const el = element('button', cls, text);
  el.type = 'button';
  el.onclick = action;
  return el;
}

export function iconButton(name, label, action) {
  const el = button('', action, 'annotation-icon');
  el.innerHTML = icon(name, 15);
  el.title = label;
  el.setAttribute('aria-label', label);
  return el;
}

const seenKey = (card) => 'pdl:annotation-seen:' + card.id;
const revision = ({ decision, entries }) => JSON.stringify([
  decision && [decision.outcome, decision.by, decision.at],
  entries.map(({ id, at, editedAt, history }) => [id, editedAt ?? at, history?.length]),
]);
export const hasUpdate = (card) => localStorage.getItem(seenKey(card)) !== revision(card);
export function markSeen(card) {
  if (!hasUpdate(card)) return;
  localStorage.setItem(seenKey(card), revision(card));
  window.dispatchEvent(new Event('annotation-seen'));
}

let stylesheet, styleReady, references = 0;
export function useStyles(signal) {
  if (!references++) {
    stylesheet = document.createElement('link');
    const path = new URL('./cards.css', import.meta.url);
    path.search = new URL(import.meta.url).search;
    stylesheet.rel = 'stylesheet';
    stylesheet.href = path.href;
    styleReady = new Promise((ready) => {
      stylesheet.onload = stylesheet.onerror = ready;
    });
    document.head.append(stylesheet);
  }
  signal.addEventListener('abort', () => {
    if (!--references) { stylesheet.remove(); stylesheet = undefined; }
  }, { once: true });
  return styleReady;
}

export function annotationPopup(container, { t, signal, dismiss, cls = '' }) {
  const panel = element('section', ('annotation-popover ' + cls).trim());
  const heading = element('header', 'annotation-heading annotation-window-head');
  const scroll = element('div', 'floating-window-scroll annotation-window-body');
  panel.setAttribute('aria-label', t.title);
  heading.append(element('strong', '', t.title), iconButton('close', t.close, dismiss));
  panel.append(heading, scroll);
  container.append(panel);
  return { frame: floatingWindow(panel, heading, { signal, dismiss }), panel, scroll };
}

export function apiFor(topicId, signal) {
  const request = async (url, method = 'GET', body, allowMissing = false) => {
    const response = await fetch(url, {
      method, signal, headers: body ? { 'content-type': 'application/json' } : undefined,
      body: body && JSON.stringify(body),
    });
    if (allowMissing && response.status === 404) return;
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || response.statusText);
    return data;
  };
  const list = (filters) => request(apiPath('/api/annotations', null, { topicId, ...filters }));
  return {
    list: async (filters) => (await list(filters)).cards,
    document: async (resource) => (await list({ resource })).document,
    read: (id) => request(apiPath('/api/topics/:topicId/annotations/:id', { topicId, id }), 'GET', undefined, true),
    create: (resource, locator, excerpt, body, kind) => request(apiPath('/api/topics/:topicId/annotations', { topicId }), 'POST', { resource, locator, excerpt, body, kind }),
    append: (id, body) => request(apiPath('/api/topics/:topicId/annotations/:id/entries', { topicId, id }), 'POST', { body }),
    ask: (id, to) => request(apiPath('/api/topics/:topicId/annotations/:id/ask', { topicId, id }), 'POST', { to }),
    edit: (id, entry, body) => request(apiPath('/api/topics/:topicId/annotations/:id/entries/:entry', { topicId, id, entry }), 'PATCH', { body }),
    removeEntry: (id, entry) => request(apiPath('/api/topics/:topicId/annotations/:id/entries/:entry', { topicId, id, entry }), 'DELETE'),
    decide: (id, outcome) => request(apiPath('/api/topics/:topicId/annotations/:id', { topicId, id }), 'PATCH', { outcome }),
    remove: (id) => request(apiPath('/api/topics/:topicId/annotations/:id', { topicId, id }), 'DELETE'),
  };
}

export function editor(t, label, send, close, { initial = '', saveLabel = t.save } = {}) {
  const form = element('form', 'annotation-editor'), area = element('textarea');
  area.required = true;
  area.rows = 3;
  area.setAttribute('aria-label', label);
  area.placeholder = label;
  area.value = initial;
  const footer = element('fieldset', 'annotation-controls annotation-editor-buttons');
  const submit = element('button', 'annotation-primary', saveLabel);
  submit.type = 'submit';
  const cancel = button(t.cancel, close);
  const error = element('p', 'annotation-error');
  error.setAttribute('role', 'status');
  footer.append(submit, cancel);
  form.append(area, footer, error);
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (footer.disabled || !area.value.trim()) return;
    error.textContent = '';
    footer.disabled = area.readOnly = true;
    try { await send(area.value, event.submitter); }
    catch (reason) { error.textContent = reason.message; }
    finally { footer.disabled = area.readOnly = false; }
  };
  return { form, area, footer, submit, cancel };
}

function showChildren(container, nodes) {
  const keep = new Set(nodes);
  for (const node of [...container.children]) if (!keep.has(node)) node.remove();
  let cursor = container.firstChild;
  for (const node of nodes) {
    if (node === cursor) cursor = cursor.nextSibling;
    else container.insertBefore(node, cursor);
  }
}

function setTime(node, date, at) {
  node.dateTime = new Date(at).toISOString();
  node.textContent = date.format(at);
}

function entryBody() { return element('div', 'annotation-body'); }

function entryRow(options, cardId, id, syncActions) {
  const { t, api, updated, date, who, openRun, can } = options;
  const node = element('li'), caption = element('div', 'annotation-entry-meta');
  const author = element('strong'), when = element('time'), body = entryBody();
  const controls = element('span', 'annotation-entry-controls');
  const history = element('details', 'annotation-history'), edited = element('summary'), older = element('ol');
  const problem = element('p', 'annotation-error');
  problem.setAttribute('role', 'status');
  history.append(edited, older);
  let entry, draft, signature;
  function close() {
    draft?.form.remove();
    draft = undefined;
    body.hidden = false;
    syncActions();
  }
  const edit = iconButton('edit', t.edit, () => {
    if (draft) { draft.area.focus(); return; }
    problem.textContent = '';
    draft = editor(t, t.editBody, async (value) => {
      await api.edit(cardId, id, value);
      close();
      await updated();
    }, close, { initial: entry.body });
    body.hidden = true;
    body.after(draft.form);
    syncActions();
    draft.area.focus();
  });
  const remove = iconButton('delete', t.remove, async () => {
    remove.disabled = true;
    problem.textContent = '';
    try { await api.removeEntry(cardId, id); await updated(); }
    catch (error) { problem.textContent = error.message; }
    finally { remove.disabled = false; }
  });
  controls.append(edit, remove);
  // An entry that answered a follow-up opens the turn that wrote it.
  const run = button(t.viewRun, () => openRun?.(entry));
  run.hidden = true;
  caption.append(author, when, run, controls);
  node.dataset.annotationEntry = id;
  node.append(caption, history, body, problem);

  function draw(data, readOnly) {
    if (data.body !== entry?.body) body.innerHTML = renderMarkdownText(data.body);
    entry = data;
    node.dataset.annotationRole = data.role;
    author.textContent = who(data.by);
    setTime(when, date, data.at);
    run.hidden = !data.turnId || !openRun;
    const fixed = readOnly || data.readOnly;
    edit.hidden = fixed || !can('annotations.edit_entry');
    remove.hidden = fixed || !can('annotations.remove_entry');
    if (edit.hidden && draft) close();
    history.hidden = !data.history?.length;
    if (history.hidden) return;
    edited.textContent = t.edited(who(data.editedBy));
    const revisions = JSON.stringify(data.history.map((revision) => [revision, who(revision.by)]));
    if (revisions !== signature) {
      signature = revisions;
      older.replaceChildren(...data.history.map((revision) => {
        const item = element('li'), meta = element('div', 'annotation-entry-meta'), time = element('time');
        setTime(time, date, revision.at);
        meta.append(element('strong', '', who(revision.by)), time);
        const previous = entryBody();
        previous.innerHTML = renderMarkdownText(revision.body);
        item.append(meta, previous);
        return item;
      }));
    }
  }
  return { node, draw, get editing() { return !!draft; } };
}

/** What may be done with a card, each by itself. */
const CHANGES = ['append', 'ask', 'decide', 'edit_entry', 'remove_entry'].map((name) => 'annotations.' + name);

function cardRow(options) {
  const { t, api, jump, location, updated, link, openRun, compact, who, member, can } = options;
  const card = element('article', 'annotation-card'), heading = element('div', 'annotation-heading');
  const title = element('strong'), decision = element('span', 'annotation-decision'), quote = element('blockquote');
  const meta = element('div', 'annotation-controls annotation-meta');
  const notice = element('p', 'annotation-error'), problem = element('p', 'annotation-error');
  notice.setAttribute('role', 'status');
  problem.setAttribute('role', 'status');
  const place = element('span', 'annotation-position');
  const entries = element('ol', 'annotation-entries'), actions = element('div', 'annotation-controls');
  const share = link && element('a', '', t.link);
  const deliveries = element('div', 'annotation-delivery'), entryViews = new Map();
  deliveries.setAttribute('aria-live', 'polite');
  let record, lastSource, failed = false, recipientChoices, deliveryState;
  const { select: recipient, setOptions } = memberSelect(t.recipient, t.pickRecipient);
  const ask = element('button', 'annotation-primary', t.reply);
  ask.type = 'submit';
  const refreshAsk = () => {
    const target = record.delivery?.targets.find(({ memberId }) => memberId === recipient.value);
    ask.disabled = !recipient.value || target?.status === 'running' || target?.status === 'pending';
  };
  recipient.onchange = refreshAsk;
  const origin = button(t.origin, async () => {
    const missing = () => {
      failed = true;
      notice.textContent = t.stale;
    };
    try { if (await jump(record, missing) === false) missing(); }
    catch (error) { problem.textContent = error.message; }
  });
  const reply = button(t.reply, () => {
    draft.form.hidden = false;
    syncActions();
    recipient.value = record.followup.defaultId ?? '';
    refreshAsk();
    draft.area.focus();
  });
  const decide = (label, outcome) => button(label, async () => {
    accept.disabled = reject.disabled = true;
    problem.textContent = '';
    try {
      draw(await api.decide(record.id, outcome));
      await updated();
    } catch (error) { problem.textContent = error.message; }
    finally { accept.disabled = reject.disabled = false; }
  });
  const accept = decide(t.accept, 'accepted'), reject = decide(t.reject, 'rejected');
  function syncActions() {
    actions.hidden = record.readOnly || [accept, reject, reply].every((one) => one.hidden) || !draft.form.hidden || [...entryViews.values()].some((entry) => entry.editing);
  }
  const close = () => {
    draft.form.reset();
    draft.form.hidden = true;
    syncActions();
  };
  const draft = editor(t, t.replyBody, async (body, submitter) => {
    const target = recipient.value, id = record.id;
    problem.textContent = '';
    draw(await api.append(id, body));
    close();
    if (submitter === ask) {
      try { draw(await api.ask(id, [target])); }
      catch (error) { problem.textContent = error.message; }
    }
    await updated();
  }, close);
  draft.form.insertBefore(recipient, draft.footer);
  draft.footer.insertBefore(ask, draft.cancel);
  draft.form.hidden = true;
  heading.append(title, decision);
  meta.append(origin, place);
  if (share) {
    share.target = '_blank';
    share.rel = 'noopener';
    meta.append(share);
  }
  actions.append(accept, reject, reply);
  card.append(heading);
  if (!compact) card.append(quote, meta, notice);
  card.append(entries, actions, draft.form, deliveries, problem);

  function drawDelivery(data) {
    const next = JSON.stringify([data.delivery, data.readOnly, can('annotations.ask'), data.delivery?.targets.map(({ memberId }) => who(memberId))]);
    if (deliveryState === next) return;
    deliveryState = next;
    deliveries.replaceChildren(...(data.delivery?.targets ?? []).map((target) => {
      const line = element('div', 'annotation-delivery-line');
      const status = element('span', '', who(target.memberId) + ' · ' + t[target.status]);
      line.dataset.status = target.status;
      line.append(status);
      if (target.turnId && openRun) line.append(button(t.viewRun, () => openRun(target)));
      if (!data.readOnly && can('annotations.ask') && ['failed', 'unwritten', 'unreached'].includes(target.status)) {
        const retry = button(t.retry, async () => {
          retry.disabled = true;
          problem.textContent = '';
          try { draw(await api.ask(record.id, [target.memberId])); await updated(); }
          catch (error) { problem.textContent = error.message; }
          finally { retry.disabled = false; }
        });
        line.append(retry);
      }
      if (target.error) line.append(element('p', 'annotation-error', target.error));
      return line;
    }));
  }

  function draw(data) {
    const source = data.resource;
    if (lastSource !== source) failed = false;
    lastSource = source;
    record = data;
    card.dataset.annotationId = data.id;
    const isReview = data.kind === 'review';
    heading.hidden = compact && !isReview;
    title.textContent = compact ? t.review : data.title;
    decision.textContent = isReview
      ? (data.decision ? t[data.decision.outcome] + ' · ' + who(data.decision.by) : (compact ? '' : t.review))
      : (data.locator ? '' : t.note);
    accept.hidden = reject.hidden = !isReview || !!data.decision || !can('annotations.decide');
    reply.hidden = !can('annotations.append');
    recipient.hidden = ask.hidden = !can('annotations.ask');
    quote.textContent = data.excerpt;
    quote.hidden = !data.excerpt;
    origin.hidden = !data.available;
    place.textContent = data.locator ? location(data.locator) : '';
    meta.hidden = !data.available && !place.textContent;
    notice.textContent = data.available ? (failed ? t.stale : '') : t.unavailable;
    if (share) {
      const href = link(data);
      share.hidden = !data.available || !href;
      if (href) share.href = href;
    }
    if ((data.readOnly || reply.hidden) && !draft.form.hidden) close();
    syncActions();
    const people = data.followup.options.map((id) => member(id) ?? { id, name: id, handle: id });
    const choices = JSON.stringify(people);
    if (choices !== recipientChoices) {
      recipientChoices = choices;
      const previous = recipient.value, ids = data.followup.options;
      setOptions(people);
      recipient.value = ids.includes(previous) ? previous : data.followup.defaultId ?? '';
    }
    refreshAsk();
    drawDelivery(data);
    const present = new Set(data.entries.map(({ id }) => id));
    for (const id of entryViews.keys()) if (!present.has(id)) entryViews.delete(id);
    showChildren(entries, data.entries.map((entry) => {
      let view = entryViews.get(entry.id);
      if (!view) { view = entryRow(options, data.id, entry.id, syncActions); entryViews.set(entry.id, view); }
      view.draw(entry, data.readOnly);
      return view.node;
    }));
    syncActions();
  }
  return { card, draw };
}

/**
 * Keep the editor in place while the card receives updates. options.member(id) names the ids cards carry. options.can(op)
 * says what may be done now, everything when it is not given.
 */
export function cardsView(container, { can = () => true, ...options }) {
  const rows = new Map();
  const date = new Intl.DateTimeFormat(options.locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  const member = (id) => options.member?.(id) ?? null, who = (id) => member(id)?.name || id;
  let shown = [], names = '';
  /* The names on the shown cards and what may be done with them, so that a rename or a permission redraws them. */
  const namesOf = (data) => JSON.stringify(data.map((card) => [
    card.entries.flatMap((entry) => [entry.by, entry.editedBy, ...(entry.history ?? []).map(({ by }) => by)]),
    card.decision?.by, card.followup.options, card.delivery?.targets.map(({ memberId }) => memberId),
  ].flat(2).filter(Boolean).map((id) => member(id) ?? id)).concat(CHANGES.map(can)));
  function show(data) {
    shown = data;
    names = namesOf(data);
    const keep = new Set(data.map(({ id }) => id));
    for (const id of rows.keys()) if (!keep.has(id)) rows.delete(id);
    const nodes = data.map((record) => {
      let row = rows.get(record.id);
      if (!row) { row = cardRow({ ...options, date, member, who, can }); rows.set(record.id, row); }
      row.draw(record);
      return row.card;
    });
    showChildren(container, nodes);
  }
  return { show, refresh() { if (namesOf(shown) !== names) show(shown); }, reveal(id) {
    const card = rows.get(id)?.card;
    const scroller = card?.closest('.floating-window-scroll');
    if (!scroller) return;
    const top = card.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    if (top < 0 || top + card.offsetHeight > scroller.clientHeight) scroller.scrollTop += top;
  } };
}

export { applyAnnotationChange, watchList } from './watch.mjs';

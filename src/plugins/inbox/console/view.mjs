export default function (ui) {
  let mentions = [], notices = [], mutedNotices = [], mentionHydrated = false;
  const ROW = ui.keyed('row'), EDIT = ui.keyed('edit'), SENDING = ui.keyed('sending'), SNAP = new Map();

  function plain(text, n) {
    return ui.line(String(text || '').replace(/^(?:@[^\s]+\s*)+/, '').replace(/[*`_#>]|\[([^\]]*)\]\([^)]*\)/g, '$1'), n);
  }
  function memberOf(from) {
    return from?.kind === 'member' ? ui.member(from.id) : null;
  }
  function whoOf(from) {
    const m = memberOf(from);
    const sys = ui.tc('host.system') !== 'host.system' ? ui.tc('host.system') : ui.tc('hl.common.system');
    return m ? m.name : from?.kind === 'system' ? sys : (from?.id || '');
  }
  function mentionItem(x) {
    const who = whoOf(x.from);
    return Object.assign({}, x, {
      key: 'm:' + x.messageId, go: 'chat-' + x.topicId + '/' + x.messageId,
      newsLabel: x.mentioned ? ui.tc('hl.chat.newsMentionWho', who) : who,
      newsBody: x.excerpt || x.content, tone: 'info', readMessageId: x.messageId,
      sig: [ui.lang(), who, x.excerpt, x.content, x.createdAt],
    });
  }
  function draftSource(draft) {
    if (!draft) return null;
    return {
      text: draft.text,
      revision: draft.revision,
      replyTo: draft.replyTo || null,
      quote: draft.quote || null,
      refs: Array.isArray(draft.refs) ? draft.refs.slice() : [],
      attachments: ui.attachmentsInText(draft.cachedAttachments || [], draft.text),
    };
  }
  function draftItem(d) {
    const t = ui.topicRef(d.topicId);
    return { ...d, key: 'd:' + d.topicId, sig: [ui.lang(), t?.title] };
  }
  function noticeItem(n) {
    const text = n.i18n ? ui.tText(n.i18n, n.text) : n.text;
    const groupTitle = n.group ? (n.group.titleI18n ? ui.tText(n.group.titleI18n, n.group.title) : n.group.title) : '';
    return { ...n, key: 'n:' + n.id, canMute: !!n.key, resolvedText: text, resolvedGroupTitle: groupTitle, sig: [ui.lang(), whoOf(n.from), groupTitle] };
  }
  function mapNoticeActions(actions, noticeId, groupAction) {
    if (!actions?.length) return [];
    return actions.map(function (action, i) {
      return {
        label: action.labelI18n ? ui.tText(action.labelI18n, action.label) : action.label,
        danger: action.danger, noticeId: noticeId, i: i, groupAction: !!groupAction,
      };
    });
  }
  function isActionableNotice(n) {
    return !!n.actions?.length;
  }
  function noticeSenderLabel(n) {
    const m = memberOf(n.from);
    if (m) return m.name;
    if (n.from?.kind === 'system') return n.resolvedGroupTitle || sysLabel();
    return n.from?.id || '';
  }
  function mentionItems() { return mentions.map(mentionItem); }
  function draftItems() { return ui.drafts.entries().map(draftItem); }
  function noticeItems() {
    const grouped = new Map();
    for (let i = 0; i < notices.length; i++) {
      const gk = notices[i].group?.key;
      if (!gk) continue;
      let bucket = grouped.get(gk);
      if (!bucket) grouped.set(gk, bucket = { entries: [], lastIndex: i });
      bucket.entries.push({ item: noticeItem(notices[i]), index: i });
      bucket.lastIndex = i;
    }
    const entries = [];
    for (let i = 0; i < notices.length; i++) {
      const n = notices[i];
      const gk = n.group?.key;
      if (!gk) {
        const item = noticeItem(n);
        entries.push({ item: item, actionable: isActionableNotice(item), sortAt: item.at, lastIndex: i });
        continue;
      }
      const bucket = grouped.get(gk);
      if (!bucket || bucket.lastIndex !== i) continue;
      if (bucket.entries.length === 1) {
        const single = bucket.entries[0];
        entries.push({ item: single.item, actionable: isActionableNotice(single.item), sortAt: single.item.at, lastIndex: single.index });
        continue;
      }
      // Time-ordered copy drives group header metadata (title, timestamp, muteId, latest group.actions owner).
      const byTime = bucket.entries.slice()
        .sort(function (a, b) { return b.item.at - a.item.at || b.index - a.index; })
        .map(function (entry) { return entry.item; });
      const newest = byTime[0];
      const actionOwner = byTime.find(function (c) { return c.group?.actions?.length; }) || null;
      // Display order inside the group: actionable children first, then newest first (later insertion breaks ties).
      const children = bucket.entries.slice()
        .sort(function (a, b) {
          return (isActionableNotice(b.item) ? 1 : 0) - (isActionableNotice(a.item) ? 1 : 0)
            || b.item.at - a.item.at
            || b.index - a.index;
        })
        .map(function (entry) { return entry.item; });
      const actionable = children.some(isActionableNotice);
      entries.push({
        item: {
          key: 'ng:' + gk,
          isGroup: true,
          groupKey: gk,
          newestId: newest.id,
          actionOwnerId: actionOwner ? actionOwner.id : '',
          items: children,
          sig: [ui.lang(), newest.resolvedGroupTitle, actionOwner ? actionOwner.id : '', children.map(function (c) { return whoOf(c.from); })],
        },
        actionable: actionable,
        sortAt: newest.at,
        lastIndex: bucket.lastIndex,
      });
    }
    // Top-level order inside notices: actionable items/groups ahead of pure info, then newest first.
    entries.sort(function (a, b) {
      return (b.actionable ? 1 : 0) - (a.actionable ? 1 : 0)
        || b.sortAt - a.sortAt
        || b.lastIndex - a.lastIndex;
    });
    return entries.map(function (entry) { return entry.item; });
  }

  const mentionsSource = ui.registerInboxSource({ id: 'mentions', title: () => ui.t('groupMentions'), order: 20, attention: true, items: mentionItems, project: mentionRow });
  ui.registerInboxSource({ id: 'drafts', title: () => ui.t('groupDrafts'), order: 30, items: draftItems, project: draftRow });
  ui.registerInboxSource({ id: 'notices', title: () => ui.t('groupNotices'), order: 40, items: noticeItems, project: noticeRow });
  const offInboxSource = ui.onInboxSourceChange(function (id) {
    if (id === 'mentions' || id === 'drafts' || id === 'notices') return;
    schedule({ attention: false });
  });

  function syncRows(sections) {
    const seen = new Set();
    const put = function (key, entry, extra) {
      if (!key || !entry) return;
      seen.add(key);
      const snap = JSON.stringify(extra !== undefined ? [entry, extra] : entry);
      if (SNAP.get(key) !== snap) {
        SNAP.set(key, snap);
        if (!ROW.set(key, entry)) ROW.touch(key);
      }
    };
    for (const section of sections || ui.inboxSections()) {
      for (const item of section.items) put(item.key, item, item.sig);
    }
    for (const key of Array.from(SNAP.keys())) {
      if (!seen.has(key)) { SNAP.delete(key); ROW.delete(key); }
    }
  }
  function close() {
    if (ui.popIsOpen('inbox.drawer')) ui.closePop('inbox.drawer', true);
  }
  const offOpened = ui.io('address.opened', close);
  ui.beforeRender(() => { if (ui.popIsOpen('inbox.drawer')) syncRows(); });

  let lastBadge = null;
  function badgeCount() {
    return ui.inboxSections().reduce(function (n, section) { return n + section.items.length; }, 0);
  }
  /* Only touch the inbox badge when the count actually changes and the drawer when it is open;
     avoid invalidating the workspace sidebar shell on every notice/draft text push. */
  function schedule({ attention = false, drawerOnly = false } = {}) {
    const open = ui.popIsOpen('inbox.drawer');
    if (open) syncRows();
    const scopes = [];
    if (open) scopes.push('drawer');
    if (!drawerOnly) {
      const nextBadge = badgeCount();
      if (lastBadge === null || nextBadge !== lastBadge) {
        lastBadge = nextBadge;
        scopes.push('badge');
      }
    }
    if (scopes.length) ui.drawSoon(scopes);
    else if (attention) ui.drawSoon([]);
  }

  function setMentions(list) {
    mentionHydrated = true;
    const next = (list || []).filter((item) => !ui.isMessageDeleted(item.messageId));
    const changed = JSON.stringify(next) !== JSON.stringify(mentions);
    mentions = next;
    if (changed) mentionsSource.touch({ attention: true });
    if (changed || lastBadge === null) schedule({ attention: changed });
  }
  /* Notices, mute rules and drafts are resources the shell always holds: read once, then each push carries the
     changed rows themselves. */
  const noticeList = ui.resource('notices', { read: () => ui.request('GET', '/api/notices'), resident: true });
  noticeList.on((items) => { notices = items; schedule(); });
  const mutedList = ui.resource('notices.muted', { read: () => ui.request('GET', '/api/notices/muted'), resident: true });
  mutedList.on((items) => { mutedNotices = items; schedule({ drawerOnly: true }); });
  /* The drafts are the composer's (the shell merges what is still being edited); the drawer lists them as they change. */
  const draftList = ui.resource('drafts');
  draftList.on(() => schedule());
  function draftSourceAt(el, key) {
    if (el?.dataset.draftSource) return JSON.parse(el.dataset.draftSource);
    return draftSource(ROW.peek(key) || ui.drafts.entries().find(d => 'd:' + d.topicId === key));
  }
  function sub(what, topicId, at) {
    return [what, ui.topicTitle(topicId), at ? ui.formatHm(Number(at)) : ''].filter(Boolean).join(' · ');
  }
  function sysLabel() {
    return ui.tc('host.system') !== 'host.system' ? ui.tc('host.system') : ui.tc('hl.common.system');
  }
  function mentionRow(x) {
    const key = x.key;
    const m = memberOf(x.from), val = EDIT.get(key)?.text ?? '', sending = !!SENDING.get(key);
    return { key: key, cardKind: 'mention', who: m ? m.id : '', icon: m ? '' : 'info', title: (m ? m.name : x.from.kind === 'system' ? sysLabel() : x.from.id) + ' · ' + plain(x.excerpt, 48), sub: sub(m ? ui.t('forYou') : ui.t('notice'), x.topicId, x.createdAt), full: x.content, topicId: x.topicId, replyTo: x.messageId, seen: true,
      hasInput: true, canReply: true, inputId: 'hl-inb-' + key, inputLabel: ui.t('replyInline'), inputPh: ui.t('replyPh', m ? ' ' + m.name : ''), inputVal: val, sending: sending,
      go: 'chat-' + x.topicId + '/' + x.messageId, goLabel: ui.t('goMessage'), goMid: x.messageId };
  }
  function draftRow(d) {
    const key = d.key;
    const t = ui.topicRef(d.topicId), editing = EDIT.get(key);
    const source = editing?.source || (ui.rowOpen('hl-inbox', key) ? draftSource(d) : null);
    const val = editing?.text ?? d.text, sending = !!SENDING.get(key);
    const where = d.replyTo ? ui.t('floorDraft') : ui.t('mainDraft');
    const shown = source || d, preview = shown.text || shown.refs?.[0]?.label || '';
    const targetMid = d.replyTo || d.quote || '';
    return { key: key, cardKind: 'draft', who: '', icon: 'edit', title: (t ? t.title : d.topicId) + ' · ' + plain(preview, 40), sub: sub(where, d.topicId, d.updatedAt), topicId: d.topicId, replyTo: d.replyTo || '',
      hasInput: true, isDraft: true, inputId: 'hl-inb-' + key, inputLabel: ui.t('editDraft'), inputPh: ui.t('editDraftPh'), inputVal: val, draftSource: source, sending: sending,
      go: targetMid ? 'chat-' + d.topicId + '/' + targetMid : 'chat-' + d.topicId, goLabel: ui.t('continueEdit'), goReply: d.replyTo || '' };
  }
  function noticeRow(n) {
    if (n.isGroup) {
      const children = n.items;
      const newest = children.find(function (c) { return c.id === n.newestId; }) || children[0];
      const senderKey = function (from) { return from?.kind === 'system' ? 'system' : (from?.kind || '') + ':' + (from?.id || ''); };
      const sameSender = children.every(function (c) { return senderKey(c.from) === senderKey(newest.from); });
      const m = sameSender ? memberOf(newest.from) : null;
      const title = newest.resolvedGroupTitle;
      const actionOwner = n.actionOwnerId ? children.find(function (c) { return c.id === n.actionOwnerId; }) : null;
      const groupActions = actionOwner ? mapNoticeActions(actionOwner.group.actions, actionOwner.id, true) : [];
      const sharedMuteCategory = newest.muteCategory && children.every(function (c) { return c.muteCategory === newest.muteCategory; }) ? newest.muteCategory : '';
      const childRows = children.map(function (c) {
        const cActions = mapNoticeActions(c.actions, c.id);
        return {
          key: c.key, id: c.id, clearId: c.id, muteId: c.id,
          title: (sameSender ? '' : whoOf(c.from) + ' · ') + plain(c.resolvedText, sameSender ? 56 : 48),
          sub: ui.formatHm(c.at),
          html: ui.markdown(c.resolvedText),
          clear: true,
          actions: cActions.length ? cActions : undefined,
          canMute: c.canMute, canMuteCategory: !!c.muteCategory, canMuteItem: !!c.muteCategory,
          go: c.open || '', goLabel: ui.t('goNotice'), goNotice: !c.actions?.length ? c.id : '', goAt: c.at,
        };
      });
      return {
        key: n.key, isGroup: true, groupKey: n.groupKey, groupListId: 'hl-inbox-ng:' + n.groupKey,
        who: m ? m.id : '', icon: m ? '' : 'info',
        title: title,
        sub: [ui.t('groupNoticeCount', children.length), ui.formatHm(newest.at)].join(' · '),
        clear: true, clearId: '', clearGroup: n.groupKey, clearLabel: ui.t('deleteNoticeGroup'),
        actions: groupActions.length ? groupActions : undefined,
        items: childRows,
        muteId: sharedMuteCategory ? newest.id : '',
        canMute: !!sharedMuteCategory, canMuteCategory: !!sharedMuteCategory, canMuteItem: false,
      };
    }
    const key = n.key;
    const m = memberOf(n.from), text = n.resolvedText;
    const actions = mapNoticeActions(n.actions, n.id);
    return { key: key, id: n.id, clearId: n.id, clearGroup: '', clearLabel: ui.t('deleteNotice'), muteId: n.id,
      who: m ? m.id : '', icon: m ? '' : 'info', title: noticeSenderLabel(n) + ' · ' + plain(text, 48), sub: [ui.t('notice'), ui.formatHm(n.at)].join(' · '), html: ui.markdown(text), clear: true,
      canMute: n.canMute, canMuteCategory: !!n.muteCategory, canMuteItem: !!n.muteCategory,
      actions: actions.length ? actions : undefined,
      go: n.open || '', goLabel: ui.t('goNotice'), goNotice: !actions.length ? n.id : '', goAt: n.at };
  }
  function mutedRow(rule) {
    const m = memberOf(rule.from), fromLabel = m ? m.name : rule.from.kind === 'system' ? sysLabel() : rule.from.id;
    const text = rule.i18n ? ui.tText(rule.i18n, rule.label) : rule.label;
    const scopeLabel = rule.scope === 'category' ? ui.t('mutedScopeCategory') : ui.t('mutedScopeItem');
    return { key: 'm:' + rule.id, id: rule.id, who: m ? m.id : '', icon: m ? '' : 'mute',
      title: fromLabel + (text ? ' · ' + plain(text, 44) : ''),
      sub: [scopeLabel, rule.key, ui.formatHm(rule.at)].filter(Boolean).join(' · ') };
  }
  function drawer() {
    const sections = ui.inboxSections();
    syncRows(sections);
    const groups = sections.map(function (section) {
      const keys = section.items.map(function (item) { return item.key; });
      return { key: section.id, title: section.title, items: ui.keyedList(keys, key => section.project(ROW.get(key))) };
    });
    const hasUnread = sections.some(section => section.items.some(item => item.readMessageId));
    const manyNotices = notices.length > 1;
    const none = sections.every(function (section) { return !section.items.length; });
    const muted = mutedNotices.map(mutedRow);
    return { title: ui.t('title'), none: none, hasUnread: hasUnread,
      manyNotices: manyNotices, hasFooter: hasUnread || manyNotices,
      hasMuted: muted.length > 0, mutedCount: muted.length, muted: muted,
      groups: groups };
  }
  function badge() {
    lastBadge = badgeCount();
    return lastBadge;
  }

  /* Hydrate once only when hot-reloaded or enabled after the SSE stream is already open. */
  if (ui.eventsConnected()) {
    ui.request('GET', '/api/inbox').then(function (list) {
      if (!mentionHydrated && !ui.signal.aborted) setMentions(list);
    }, function () {});
  }
  for (const list of [noticeList, mutedList, draftList]) list.load().catch(() => {});

  function replySendAction(d) {
    const key = d.key, topicId = d.topic, replyTo = d.replyto || '';
    const el = document.getElementById('hl-inb-' + key);
    const content = String((el ? el.value : EDIT.peek(key)?.text) || '').trim();
    if (!content || SENDING.peek(key)) return;
    SENDING.set(key, true); ui.render('drawer');
    const body = { content: content }; if (replyTo) body.replyTo = replyTo;
    return ui.request('POST', '/api/topics/' + topicId + '/messages', body).then(function () {
      EDIT.delete(key);
    }).catch(function (error) { ui.fail(error); }).then(function () {
      SENDING.delete(key); ui.render('drawer');
    });
  }
  function draftSendAction(d) {
    const key = d.key, topicId = d.topic;
    const editing = EDIT.peek(key);
    const source = editing?.source || draftSourceAt(document.getElementById('hl-inb-' + key), key);
    const raw = (editing?.text ?? source?.text ?? '').trim();
    if (!source || (!raw && !(source.refs || []).length) || SENDING.peek(key)) return;
    SENDING.set(key, true); ui.render('drawer');
    return ui.drafts.send(topicId, source, raw, !!editing).then(function (sent) {
      if (sent) EDIT.delete(key);
    }).catch(ui.fail).finally(function () {
      SENDING.delete(key); ui.render('drawer');
    });
  }

  return {
    models: { drawer: drawer, badge: badge },
    inputs: {
      type(e) {
        const target = e?.target, key = target?.dataset?.key, kind = target?.dataset?.kind;
        if (!key) return;
        const source = EDIT.peek(key)?.source || (kind === 'draft' ? draftSourceAt(target, key) : undefined);
        if (kind === 'draft' && !source) return;
        EDIT.set(key, { text: target.value, source: source });
      },
    },
    actions: {
      go(d) {
        if (/^https?:\/\//.test(d.a)) return void window.open(d.a, '_blank', 'noopener');
        const after = function () {
          if (ui.signal.aborted) return;
          close();
          if (d.mid) ui.readMessage(d.topic, d.mid);
          if (d.notice) ui.request('DELETE', '/api/notices/' + d.notice + '?at=' + d.at).catch(function (error) { ui.fail(error); });
        };
        if (d.reply) {
          const chat = /^chat-([^/]+)(?:\/(.+))?$/.exec(String(d.a || '').replace(/^#/, ''));
          if (chat) return ui.openTopic(chat[1], { mid: chat[2] || d.reply, openReply: true, after: after });
        }
        return ui.go(d.a, after);
      },
      readAll() {
        return ui.request('POST', '/api/inbox/read').then(function (result) {
          if (result && result.read) ui.toast(ui.t('readAllDone', result.read));
        }).catch(ui.fail);
      },
      readMessage(d) { return ui.readMessage(d.topic, d.mid); },
      replySend: replySendAction,
      submit(d) {
        if (d.kind === 'draft') return draftSendAction(d);
        return replySendAction(d);
      },
      draftSend: draftSendAction,
      draftClear(d) {
        EDIT.delete(d.key);
        return ui.drafts.clear(d.topic);
      },
      noticeAct(d) {
        const getAction = function () {
          const notice = notices.find(function (n) { return n.id === d.id; });
          return (d.group === true || d.group === 'true' ? notice?.group?.actions : notice?.actions)?.[d.i];
        };
        const action = getAction();
        if (!action) return;
        if (action.open) {
          ui.go(action.open, close);
          return;
        }
        const emitNoticeAction = function (detail) {
          if (typeof ui.emit === 'function') ui.emit('notice.action', detail);
        };
        const run = function (values) {
          emitNoticeAction({ stage: 'start', method: action.method, path: action.path });
          return ui.request(action.method, action.path, Object.assign({}, action.body, values)).then(function (result) {
            if (typeof result?.feedback === 'string') ui.toast(result.feedback);
            emitNoticeAction({ stage: 'done', method: action.method, path: action.path, result: result });
          }, function (error) {
            emitNoticeAction({ stage: 'error', method: action.method, path: action.path });
            throw error;
          });
        };
        if (!action.confirm) return run().catch(function (error) { ui.fail(error); });
        const confirm = action.confirm;
        const cTitle = confirm.titleI18n ? ui.tText(confirm.titleI18n, confirm.title) : confirm.title;
        const cText = confirm.textI18n ? ui.tText(confirm.textI18n, confirm.text) : confirm.text;
        const cOk = confirm.okI18n ? ui.tText(confirm.okI18n, confirm.ok || action.label) : (confirm.ok || (action.labelI18n ? ui.tText(action.labelI18n, action.label) : action.label));
        const fields = (confirm.fields || []).map(function (field, index) {
          const id = 'notice-field-' + index;
          const label = field.labelI18n ? ui.tText(field.labelI18n, field.label) : field.label;
          if (field.options) return { id: id, label: label, options: field.options.map(function (option) { return { v: option.value, label: option.label }; }), value: field.options[0]?.value };
          return { id: id, check: label };
        });
        ui.dialog({ title: cTitle, text: { parts: String(cText || '').split('\n').flatMap(function (line, index) { return index ? [{ br: true }, { lit: line }] : [{ lit: line }]; }) },
          ok: cOk, danger: action.danger, fields: fields.length ? fields : undefined, on: function () {
            if (JSON.stringify(getAction()) !== JSON.stringify(action)) return ui.toast(ui.t('noticeUpdated'));
            const values = {};
            (confirm.fields || []).forEach(function (field, index) {
              const id = 'notice-field-' + index;
              values[field.name] = field.check ? !!document.getElementById(id)?.checked : ui.val(id);
            });
            return run(values);
          }
        });
      },
      noticeClear(d) {
        const path = d.id ? '/api/notices/' + encodeURIComponent(d.id)
          : d.group ? '/api/notices?group=' + encodeURIComponent(d.group)
          : '/api/notices';
        return ui.request('DELETE', path).catch(function (error) { ui.fail(error); });
      },
      noticeMute(d) {
        return ui.request('POST', '/api/notices/' + d.id + '/mute', d.scope ? { scope: d.scope } : {}).then(function (rule) {
          ui.toast(rule?.scope === 'category' ? ui.t('mutedCategoryDone') : ui.t('mutedItemDone'));
        }).catch(function (error) { ui.fail(error); });
      },
      noticeUnmute(d) {
        return ui.request('DELETE', '/api/notices/muted/' + d.id).then(function () {
          ui.toast(ui.t('unmutedDone'));
        }).catch(function (error) { ui.fail(error); });
      },
      deleteMessage(d) { return ui.deleteMessage(d.mid); },
    },
    events: {
      open() {
        if (mentions.length) {
          mentions = [];
          mentionHydrated = false;
          mentionsSource.touch({ attention: true });
          schedule({ attention: true });
        }
      },
      inbox(change) { if (change?.op === 'replace') setMentions(change.items); },
      'message.deleted'(d) {
        if (!d?.id) return;
        const next = mentions.filter(item => item.messageId !== d.id);
        if (next.length !== mentions.length) {
          mentions = next;
          mentionsSource.touch({ attention: true });
          schedule({ attention: true });
        }
      },
    },
    dispose() {
      offOpened();
      offInboxSource();
      lastBadge = null;
      mentions = [];
      notices = [];
      mutedNotices = [];
      SNAP.clear();
      ROW.clear();
      EDIT.clear();
      SENDING.clear();
    },
  };
}

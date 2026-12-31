/* The composer: new topics, sending, attachment marks, replies and quotes. */
'use strict';
/* Open the composer for a new topic. */
let hlNewCreated = null;
A.hlNew = function () { hlDraftFlush(); hlComposerPickerClose(); hlNewCreated = null; HU.newParent = ''; HU.newFrom = null; HL.topic = null; S.thread = null; S.panel = null; S.ws.pop = null; S.panelWide = false; HU.floor = null; HU.quote = ''; HU.composeLocal = false; go('chat', { keep: true }); render(true); focusField(HL_COMPOSE_INPUT); };
A.send = function () {
  const t = HL.topic;
  if (HU.newSending || (t && hlCant(t.id, 'channel.send'))) return;
  if (!t) {
    const raw = (document.getElementById(HL_COMPOSE_INPUT)?.value ?? HU.newText).trim();
    if (!raw) return;
    return hlStartComposerTopic(raw, function (topic) { return hlComposerSend(topic, null, '', [], topic.text); }, HU.newFrom);
  }
  return hlComposerSend(t, HU.floor, HU.quote, hlComposeRefs(t.id));
};
/* The request owns the lock, including synchronous setup and the whole async write. */
function hlWithSendLock(state, key, start) {
  const job = (async function () {
    try {
      state[key] = true;
      return await start();
    } finally {
      state[key] = false;
      render(true);
    }
  })();
  render(true);
  return job;
}
/* Sending and the first upload both need a real topic. Keep its ID through a failed open or relay. */
function hlStartComposerTopic(raw, ready, from) {
  if (HU.newSending) return;
  hlComposerPickerClose(HL_COMPOSE_INPUT);
  const { content, directories } = hlTakeDirectories(raw);
  const parentId = HU.newParent, topicRefs = new Map(hlNewTopicRefs);
  return hlWithSendLock(HU, 'newSending', async function () {
    let made = hlNewCreated;
    if (!made) {
      const topic = await hlFetch('POST', '/api/topics', { ...(parentId ? { parentId } : {}), ...(directories.length ? { refs: directories } : {}) });
      made = hlNewCreated = { id: topic.id, relayed: false };
    } else if (directories.length) {
      await hlSaveDraftDirectories(made.id, directories);
    }
    if (from && content.trim() && !made.relayed) {
      await hlFetch('POST', webApiPath('/api/topics/:id/relay', { id: made.id }), {
        fromTopic: from.topic, fromThread: from.thread, content: hlSerializeTopicMarks(content.trim(), null, false),
      });
      made.relayed = true;
    }
    await hlOpenTopic(made.id);
    const t = HL.topic;
    if (!made.relayed) {
      t.topicRefs = topicRefs;
      if (content) { t.text = content; hlDraftSchedule(t, content); }
    }
    hlNewCreated = null;
    HU.newParent = ''; HU.newFrom = null; HU.newText = '';
    hlNewTopicRefs.clear(); localStorage.removeItem('hostlet.newDraft');
    go('chat', { p: made.id, keep: true });
    if (!made.relayed) return ready(t);
  }).catch(hlFail);
}
/* The composer's one button stops every turn that runs in this topic. */
A.stop = function () { const t = HL.topic; if (t) hlFetch('POST', webApiPath('/api/topics/:id/stop', { id: t.id })).catch(hlFail); };
/* There is one composer and one draft per channel. Selecting a reply or quote only sets the delivery target. */
function hlIsComposer(id) { return id === HL_COMPOSE_INPUT; }
function hlComposerDraft() { return HL.topic; }
const hlSendingTopics = new Map();
function hlTopicSending(topicId) {
  return !!(topicId && (hlSendingTopics.get(topicId) || 0) > 0);
}
function hlMarkTopicSending(topicId, on) {
  if (!topicId) return;
  const next = (hlSendingTopics.get(topicId) || 0) + (on ? 1 : -1);
  if (next > 0) hlSendingTopics.set(topicId, next);
  else hlSendingTopics.delete(topicId);
}
function hlComposerSending(topic) {
  return !!(topic ? (topic.draft?.sending || hlTopicSending(topic.id)) : HU.newSending);
}
function hlComposerSyncInput() {
  const el = document.getElementById(HL_COMPOSE_INPUT), draft = hlComposerDraft();
  if (el && draft) {
    const text = draft.text || '';
    if (el.value !== text) el.value = text;
    hlPaintDraftMarks(el);
  }
}
function hlComposerLoad() {
  hlComposerSyncInput();
  focusField(HL_COMPOSE_INPUT);
}
/* One model and one send for the composer, whether it sends to the main line, a quote, or a floor. */
function hlComposerModel(o) {
  const draft = o.draft || null, text = draft ? draft.text || '' : o.text || '';
  const hasDraft = !!(String(text).trim() || (draft && draft.attach && draft.attach.length) || (o.refs || []).length);
  return {
    composerKey: o.key || '', inputId: o.inputId, inputLabel: o.label, inputAct: o.inputAct, sendAct: o.sendAct,
    on: o.on, lanes: !!o.lanes, running: !!o.running,
    /* The button turns into stop only while a turn runs and there is nothing to send. */
    stop: !!o.running && !hasDraft && !o.sending,
    hasReferences: !!o.hasReferences, composeRefs: o.refs || [],
    hasQuote: !!o.hasQuote, quoteLabel: o.quoteLabel || '',
    hasFloor: !!o.hasFloor, floorLabel: o.floorLabel || '',
    attach: draft ? hlAttachmentRow(draft, o.inputId) : (o.attach || null),
    routeHint: o.routeHint || null,
    placeholder: o.cant || tc('hl.composer.topicHint', o.placeholder),
    input: { value: text, sending: !!o.sending, disabled: !!o.sending || !!o.cant },
    value: text, sending: !!o.sending
  };
}
/* Live routing and visibility preview for topics with external members or locked local floors.
   Mirrors core conversationTargets (markedOnly mentions for owner) and startingVisibility. */
const HL_MENTION_LINE_PREFIX = /^\s*(?:(?:>\s*)|(?:[-*+]\s+)|(?:\d+[.)]\s+))*/;
let HL_COMPOSER_HINT_SIG = '';
function hlComposerHintRemember(sig) { HL_COMPOSER_HINT_SIG = sig || ''; }
function hlFindMarkedMentions(text, candidates) {
  if (!text || !text.includes(HL_MENTION_MARK)) return [];
  const byLength = (candidates || []).map(function (m) { return { memberId: m.id, handle: String(m.handle || '').toLowerCase() }; })
    .filter(function (x) { return x.handle; })
    .sort(function (a, b) { return b.handle.length - a.handle.length; });
  if (!byLength.length) return [];
  const found = [], seen = new Set();
  let fenced = false;
  for (const raw of text.split(/\r?\n/)) {
    const start = hlMentionSyntax?.mentionLineStart ? hlMentionSyntax.mentionLineStart(raw) : HL_MENTION_LINE_PREFIX.exec(raw)[0].length;
    const line = raw.slice(start).toLowerCase();
    if (line.startsWith('```')) { fenced = !fenced; continue; }
    if (fenced) continue;
    const prose = line.replace(/(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)/g, ' ');
    for (let at = prose.indexOf('@'); at >= 0; at = prose.indexOf('@', at + 1)) {
      if (at > 0 && /[a-z0-9_]/.test(prose.charAt(at - 1))) continue;
      const hit = byLength.find(function (entry) {
        return prose.startsWith(entry.handle, at + 1) && prose.charAt(at + 1 + entry.handle.length) === HL_MENTION_MARK;
      });
      if (hit && !seen.has(hit.memberId)) { seen.add(hit.memberId); found.push(hit.memberId); }
    }
  }
  return found;
}
function hlComposerTargetMessages(t, floor, quote) {
  if (!t) return { target: null, floorHead: null, quoted: false };
  const find = function (id) { return id ? (t.messages?.find(function (m) { return m.id === id; }) || t.draftTargets?.[id] || null) : null; };
  if (floor && (floor.mid || floor.thread)) {
    return { target: find(floor.mid || floor.thread), floorHead: find(floor.thread), quoted: false };
  }
  if (quote) return { target: find(quote), floorHead: null, quoted: true };
  return { target: null, floorHead: null, quoted: false };
}
function hlComposerLockedVisibility(t, floor, quote) {
  const { target, floorHead } = hlComposerTargetMessages(t, floor, quote);
  if (hlMsgRestricted(target)) return target.visibility;
  if (hlMsgRestricted(floorHead)) return floorHead.visibility;
  return null;
}
function hlComposerRoutingState(t, floor, quote, rawText) {
  const topic = t && hlTopic(t.id);
  if (!t || !topic || topic.archivedAt != null || hlTopicViewSpec(t.id)?.composer === false) return null;
  const hasLocalScope = hlTopicHasLocalScope(topic.id);
  const lockedVis = hlComposerLockedVisibility(t, floor, quote);
  const { target, quoted } = hlComposerTargetMessages(t, floor, quote);
  const author = target?.from?.kind === 'member' ? target.from.id : null;
  const outside = hlIsExternalMember(author, topic.id);
  if (!hasLocalScope && !outside) return null;
  const text = rawText !== undefined ? rawText : (t.text || '');
  const availList = hlRecipients(topic.id);
  const availIds = new Set(availList.map(function (m) { return m.id; }));
  const available = function (id) { return availIds.has(id); };
  const mentioned = hlFindMarkedMentions(text, hlIdentities(topic.id));
  let specified = mentioned;
  const answerTo = quoted ? undefined : target?.parts?.map(function (part) { return part.answerTo; }).find(function (id) { return typeof id === 'string'; });
  if (!specified.length && answerTo && answerTo !== HL.owner.id) specified = [answerTo];
  if (!specified.length && author) {
    // A historical display profile cannot decide whether this topic routes replies for a read-only visitor.
    const sender = hlMember(author) || (HL_RECIPIENTS.ready(topic.id) && HL_RECIPIENTS.get(author, topic.id));
    if (author === HL.owner.id) specified = (target.to || []).filter(function (id) { return id !== HL.owner.id; });
    else if (!sender || (sender.kind !== 'plugin' && sender.kind !== 'external') || sender.canReceive) specified = [author];
  }
  let to = [], channel = false, unavailable = '';
  if (specified.length) {
    to = specified.filter(available);
    if (!to.length) unavailable = specified[0];
  } else {
    const routing = topic.routing;
    if (routing?.mode === 'fix') {
      if (routing.target === 'topic') channel = true;
      else if (available(routing.target)) to = [routing.target];
      else unavailable = routing.target;
    } else {
      let previous = '';
      if (Array.isArray(t.recentContacts)) {
        for (const id of t.recentContacts) {
          if (id === HL.owner.id) continue;
          if (available(id)) { to = [id]; break; }
          if (!previous && hlMember(id)?.enabled) previous = id;
        }
      } else {
        const msgs = t.messages || [];
        for (let i = msgs.length - 1; i >= 0 && !to.length; i--) {
          const m = msgs[i];
          if (m.from?.kind !== 'member' || m.from.id !== HL.owner.id || !Array.isArray(m.to)) continue;
          for (const id of m.to) {
            if (id === HL.owner.id) continue;
            if (available(id)) { to = [id]; break; }
            if (!previous && hlMember(id)?.enabled) previous = id;
          }
        }
      }
      if (!to.length) {
        const def = !previous ? hlDefaultMemberId() : '';
        if (def && available(def)) to = [def];
        else if (previous) unavailable = previous;
        else if (def) unavailable = def;
        else if (availList.length === 1) to = [availList[0].id];
      }
    }
  }
  const isListLocked = Array.isArray(lockedVis);
  const blockedIds = lockedVis ? to.filter(function (id) { return !hlVisibilityAllowsMember(lockedVis, hlIdentity(id, topic.id)); }) : [];
  const blockedExternal = blockedIds.map(function (id) { return hlIdentity(id, topic.id)?.name || id; });
  let visibility = 'all', locked = false, canToggle = false;
  if (lockedVis) {
    visibility = isListLocked ? 'restricted' : 'local';
    locked = true;
  } else if (to.some(function (id) { return !hlMember(id); }) || (channel && !to.length)) {
    visibility = 'all';
  } else if (to.length) {
    const defaultVis = topic.visibility === 'local' ? 'local' : 'all';
    if (defaultVis === 'local') visibility = 'local';
    else {
      canToggle = true;
      visibility = HL.topic === t && HU.composeLocal ? 'local' : 'all';
    }
  }
  const sep = tc('hl.common.sepList');
  const local = visibility === 'local';
  const baseToLabel = blockedExternal.length
    ? tc(isListLocked ? 'hl.composer.restrictedNoMember' : 'hl.composer.localNoExternal', blockedExternal.join(sep))
    : to.length
      ? tc('hl.composer.routeTo', to.map(function (id) { return hlIdentity(id, topic.id)?.name || id; }).join(sep))
      : channel
        ? tc('hl.composer.routeTopic')
        : unavailable
          ? tc('hl.composer.routeUnavailable', hlIdentity(unavailable, topic.id)?.name || unavailable)
          : tc('hl.composer.routeNone');
  const toLabel = canToggle && !local ? tc('hl.composer.routePublic', baseToLabel) : baseToLabel;
  const visTip = blockedExternal.length
    ? baseToLabel
    : isListLocked
      ? tc('hl.composer.visRestrictedTip', hlMsgListScopeLabel(lockedVis, topic.id))
      : locked
        ? tc('hl.composer.visLockedTip')
        : canToggle
          ? tc(local ? 'hl.composer.visTogglePublicTip' : 'hl.composer.visToggleLocalTip')
          : local
            ? tc('hl.composer.visDefaultLocalTip')
            : tc('hl.composer.visPublicTip');
  const sig = [
    to.join(','), channel ? 1 : 0, unavailable, blockedIds.join(','),
    visibility, locked ? 1 : 0, canToggle ? 1 : 0,
    isListLocked ? lockedVis.join(',') : '', S.lang || ''
  ].join('|');
  return {
    to: to, channel: channel, unavailable: unavailable, blockedExternal: blockedExternal,
    visibility: visibility, local: local, locked: locked, listScoped: isListLocked, canToggle: canToggle,
    toLabel: toLabel, toTone: blockedExternal.length ? 'danger' : '',
    icon: canToggle || local || locked ? 'lock' : 'globe',
    visLabel: tc(isListLocked ? 'hl.composer.visRestricted' : canToggle || local ? 'hl.composer.visLocal' : 'hl.composer.visPublic'),
    visTone: blockedExternal.length ? 'danger' : (local || locked) ? 'info' : '',
    visTip: visTip,
    visAct: canToggle ? 'hlComposerToggleLocal' : '',
    pressed: canToggle ? local : null,
    sig: sig,
  };
}
A.hlComposerToggleLocal = function () {
  const t = HL.topic;
  if (!t || hlComposerSending(t)) return;
  const hint = hlComposerRoutingState(t, HU.floor, HU.quote);
  if (!hint?.canToggle) return;
  HU.composeLocal = !HU.composeLocal;
  render(true);
};
async function hlSaveDraftDirectories(topicId, directories) {
  const read = function () { return hlFetch('GET', webApiPath('/api/topics/:id', { id: topicId })); };
  let topic = await read();
  for (const directory of directories) {
    const has = function (record) { return record.refs.some(function (ref) { return ref.path === directory; }); };
    if (has(topic)) continue;
    try {
      topic = await hlFetch('POST', webApiPath('/api/topics/:id/refs', { id: topicId }), { path: directory });
    } catch (error) {
      /* A second page can add the same directory between the read and the write. */
      topic = await read();
      if (!has(topic)) throw error;
    }
  }
}
async function hlSendDraftPayload(topicId, body, revision, directories) {
  if (directories.length) await hlSaveDraftDirectories(topicId, directories);
  if (body.content || body.attachments?.length) return hlFetch('POST', webApiPath('/api/topics/:id/messages', { id: topicId }), { ...body, draftRevision: revision });
  if (revision === undefined) return {};
  const draft = await hlFetch('PUT', webApiPath('/api/topics/:id/draft', { id: topicId }), { revision: revision });
  return draft.conflict ? {} : { draft: draft };
}
function hlDraftAttachmentPaths(attachments, text) {
  return hlAttachmentsInText(attachments || [], text || '').map(function (file) { return file.path; });
}
function hlDraftMatchesSource(d, source, refs, attachments) {
  if (!d) return false;
  if ((d.text || '') !== (source.text || '')) return false;
  if ((d.replyTo || null) !== (source.replyTo || null)) return false;
  if ((d.quote || null) !== (source.quote || null)) return false;
  if (JSON.stringify(d.refs || []) !== JSON.stringify(refs)) return false;
  if (attachments !== undefined
    && JSON.stringify(hlDraftAttachmentPaths(attachments, d.text)) !== JSON.stringify(hlDraftAttachmentPaths(source.attachments, source.text))) {
    return false;
  }
  return true;
}
/* Send one already snapshotted draft through the same serialized revision transaction as the composer. */
async function hlSendDraftSnapshot(topicId, source, text, edited) {
  if (!source) return false;
  const raw = String(text ?? source.text ?? '').trim();
  const picked = hlTakeDirectories(raw);
  const refs = source.refs || [];
  if (!raw && !refs.length) return false;
  const t = HL.topic?.id === topicId ? HL.topic : null, slot = t && hlDraftSlot(t);
  const sameSlot = !!slot && (slot.revision ?? 0) === source.revision && hlDraftMatchesSource(slot, source, refs, t.attach);
  const localEntry = HL.drafts.find(function (d) { return typeof d !== 'string' && d.topicId === topicId; }) || null;
  const sameEntry = !sameSlot && !edited && localEntry && localEntry.revision === source.revision
    && hlDraftMatchesSource(localEntry, source, refs, hlReadCachedAttachments(topicId))
    ? localEntry : null;
  const trackSending = Boolean(sameSlot || sameEntry);
  if (trackSending && (slot?.sending || hlTopicSending(topicId))) return false;
  const scheduled = trackSending && hlCancelDraftSave(topicId);
  if (sameSlot) slot.sending = true;
  if (trackSending) hlMarkTopicSending(topicId, true);
  const body = { content: hlComposeBody(picked.content.trim(), refs) };
  const files = hlAttachmentsInText(source.attachments, raw);
  if (files.length) body.attachments = files.map(function (file) { return file.path; });
  if (source.replyTo) body.replyTo = source.replyTo;
  else if (source.quote) body.quote = source.quote;
  const editBeforeQueue = slot?.edit;
  try {
    return hlDraftWrite(topicId, async function () {
      try {
        const edit = slot?.edit;
        const currentTopic = HL.topic?.id === topicId ? HL.topic : null;
        const currentSlot = currentTopic && hlDraftSlot(currentTopic);
        const currentEntry = HL.drafts.find(function (d) { return typeof d !== 'string' && d.topicId === topicId; }) || null;
        const currentSameSlot = Boolean(sameSlot && hlDraftMatchesSource(slot, source, refs, t.attach)
          && (!currentEntry || (currentEntry.revision === (slot.revision ?? 0) && hlDraftMatchesSource(currentEntry, source, refs))));
        const currentSameEntry = Boolean(sameEntry && currentEntry === sameEntry
          && hlDraftMatchesSource(sameEntry, source, refs, hlReadCachedAttachments(topicId)));
        if (!edited && !currentSameSlot && !currentSameEntry) {
          const activeTopic = currentTopic || t;
          const activeSlot = currentSlot || slot;
          const activeMatches = Boolean(activeSlot && (activeSlot.revision ?? 0) === source.revision
            && hlDraftMatchesSource(activeSlot, source, refs, activeTopic.attach)
            && (!currentEntry || (currentEntry.revision === (activeSlot.revision ?? 0) && hlDraftMatchesSource(currentEntry, source, refs))));
          const entryMatches = Boolean(currentEntry && currentEntry.revision === source.revision
            && hlDraftMatchesSource(currentEntry, source, refs, hlReadCachedAttachments(topicId)));
          if (!(activeSlot ? activeMatches : entryMatches)) {
            if (scheduled) {
              if (slot && slot.edit === edit && edit === editBeforeQueue) await hlDraftSchedule(t, t.text, { inQueue: true });
              else if (!slot) scheduled();
            }
            if (typeof toast === 'function') toast(tc('hl.composer.draftUpdated'));
            render(true);
            return false;
          }
        }
        let sent, revision;
        try {
          if (currentSameSlot && !edited) revision = await hlDraftRevision(t, slot);
          else if (currentSameEntry) revision = sameEntry.revision;
          else revision = source.revision;
          sent = await hlSendDraftPayload(topicId, body, revision, picked.directories);
        } catch (error) {
          if (currentSameSlot && hlClearDeletedDraftTarget(t, slot, null)) await hlDraftSchedule(t, t.text, { inQueue: true });
          else if (scheduled) {
            if (slot && slot.edit === edit && edit === editBeforeQueue) await hlDraftSchedule(t, t.text, { inQueue: true });
            else if (!slot) scheduled();
          }
          throw error;
        }
        const sameRevision = slot && (slot.revision ?? 0) === (revision ?? 0);
        if (sent.draft) {
          hlRestoreDraftAttachments(topicId, sent.draft);
          if (sameRevision) {
            slot.revision = sent.draft.revision;
            if (slot.edit === edit) {
              slot.replyTo = null;
              slot.quote = null;
              slot.refs = [];
            }
          }
          if (!slot || slot.edit === edit) hlDraftUpsertLocal(topicId, '', sent.draft.revision, null, null, []);
          if (!slot || (currentSameSlot && sameRevision && slot.edit === edit)) {
            hlDropComposeRefs(topicId, refs.map(function (ref) { return ref.id; }));
          }
        } else if (currentSameSlot && sameRevision) {
          delete slot.revision;
        }
        if (currentSameSlot && sameRevision && slot.edit === edit) {
          slot.text = '';
          t.text = '';
          t.attach = [];
          t.topicRefs?.clear();
          if (HL.topic === t) {
            HU.floor = null;
            HU.quote = '';
            hlComposerSyncInput();
          }
        }
        return true;
      } finally {
        if (sameSlot) slot.sending = false;
        if (trackSending) hlMarkTopicSending(topicId, false);
      }
    });
  } catch (error) {
    if (sameSlot) slot.sending = false;
    if (trackSending) hlMarkTopicSending(topicId, false);
    throw error;
  }
}
function hlClearDeletedDraftTarget(t, slot, floor) {
  let cleared = false;
  if (slot.replyTo && (HL_DELETED.has(slot.replyTo) || (floor?.thread && HL_DELETED.has(floor.thread)))) {
    slot.replyTo = null;
    if (HL.topic === t && HU.floor && (HL_DELETED.has(HU.floor.mid) || HL_DELETED.has(HU.floor.thread))) HU.floor = null;
    cleared = true;
  }
  if (slot.quote && HL_DELETED.has(slot.quote)) {
    slot.quote = null;
    if (HL.topic === t && HU.quote && HL_DELETED.has(HU.quote)) HU.quote = '';
    cleared = true;
  }
  if (HL.topic === t) {
    const nextReply = HU.floor ? (HU.floor.mid || HU.floor.thread || null) : null;
    const nextQuote = !nextReply && HU.quote ? HU.quote : null;
    if ((slot.replyTo || null) !== nextReply || (slot.quote || null) !== nextQuote) cleared = true;
  }
  return cleared;
}
function hlComposerSend(t, floor, quote, refs, source) {
  const slot = hlDraftSlot(t);
  if (slot.sending) return;
  const checkRaw = source ?? document.getElementById(HL_COMPOSE_INPUT)?.value ?? t.text ?? '';
  const checkPicked = hlTakeDirectories(checkRaw);
  const checkContent = hlSerializeTopicMarks(checkPicked.content.trim(), t, false);
  const checkFiles = (t.attach || []).map(function (a) { return a.path; });
  if (!checkContent && !checkFiles.length && !(refs || []).length && !checkPicked.directories.length) return;
  const initialFloor = HL.topic === t ? HU.floor : floor;
  const initialQuote = !initialFloor ? (HL.topic === t ? HU.quote : quote) : '';
  const boundReplyTo = initialFloor ? (initialFloor.mid || initialFloor.thread || '') : '';
  const boundThread = initialFloor?.thread || boundReplyTo;
  const boundQuote = !boundReplyTo && initialQuote ? initialQuote : '';
  const initialTargets = hlComposerTargetMessages(t, initialFloor, initialQuote);
  const lockedVis = hlComposerLockedVisibility(t, initialFloor, initialQuote);
  const checkHint = hlComposerRoutingState(t, initialFloor, initialQuote, checkContent);
  if (checkHint?.blockedExternal?.length) {
    toast(checkHint.toLabel);
    return;
  }
  // Bind any restricted (or not-yet-loaded) reply/quote target at click time so deleting that message while queued or
  // in flight stops the send instead of dropping replyTo/quote and turning a restricted message into a public floor.
  const hasLocalScope = hlTopicHasLocalScope(t.id);
  const hasRestrictedTarget = Boolean(Array.isArray(lockedVis) || (lockedVis === 'local' && hasLocalScope));
  const boundRestricted = Boolean((boundReplyTo || boundQuote) && (hasRestrictedTarget || (hasLocalScope && !initialTargets.target && !initialTargets.floorHead)));
  // Preserve any local-only guarantee already shown at click time (manual toggle, topic default 'local', or 'local'
  // floor) through draft queuing and HTTP flight so concurrent routing changes cannot silently widen it to 'all'.
  // Leave member-list (string[]) floors to host inheritance so we never widen a narrower member subset to 'local'.
  const requestedLocal = Boolean(checkHint?.local && !checkHint.listScoped);
  hlComposerPickerClose(HL_COMPOSE_INPUT);
  const editBeforeQueue = slot.edit, scheduled = hlCancelDraftSave(t.id);
  let shouldLoad = false;
  return hlWithSendLock(slot, 'sending', () => {
    hlMarkTopicSending(t.id, true);
    try {
      return hlDraftWrite(t.id, async function () {
        try {
          const active = HL.topic === t;
          const edit = slot.edit;
          if (boundRestricted) {
            const gone = (boundReplyTo && (HL_DELETED.has(boundReplyTo) || (boundThread && HL_DELETED.has(boundThread))))
              || (boundQuote && HL_DELETED.has(boundQuote));
            if (gone) {
              if (hlClearDeletedDraftTarget(t, slot, initialFloor) || (scheduled && slot.edit === edit && edit === editBeforeQueue)) {
                await hlDraftSchedule(t, t.text, { inQueue: true });
              }
              if (HL.topic === t) shouldLoad = true;
              toast(tc('hl.composer.restrictedTargetDeleted'));
              return;
            }
          }
          const sendFloor = boundRestricted
            ? (boundReplyTo ? { thread: boundThread, mid: boundReplyTo } : null)
            : (active ? HU.floor : (slot.replyTo ? { thread: floor?.thread || slot.replyTo, mid: slot.replyTo } : null));
          const sendQuote = boundRestricted
            ? boundQuote
            : (!sendFloor ? (active ? HU.quote : (slot.quote || '')) : '');
          const sendRefs = (active ? hlComposeRefs(t.id) : (slot.refs || refs || [])).slice();
          const raw = source ?? (active ? document.getElementById(HL_COMPOSE_INPUT)?.value : undefined) ?? t.text ?? '';
          const picked = hlTakeDirectories(raw);
          const content = hlSerializeTopicMarks(picked.content.trim(), t, false);
          const files = (t.attach || []).map(function (a) { return a.path; });
          if (!content && !files.length && !sendRefs.length && !picked.directories.length) return;
          const body = { content: hlComposeBody(content, sendRefs) };
          if (files.length) body.attachments = files;
          if (sendFloor) body.replyTo = sendFloor.mid || sendFloor.thread;
          else if (sendQuote) body.quote = sendQuote;
          const sendHint = hlComposerRoutingState(t, sendFloor, sendQuote, content);
          if (sendHint?.blockedExternal?.length) {
            if (scheduled && slot.edit === edit && edit === editBeforeQueue) await hlDraftSchedule(t, t.text, { inQueue: true });
            if (HL.topic === t) shouldLoad = true;
            toast(sendHint.toLabel);
            return;
          }
          if (requestedLocal) {
            const external = (sendHint?.to || []).filter(function (id) { return !hlMember(id); });
            if (external.length) {
              if (scheduled && slot.edit === edit && edit === editBeforeQueue) await hlDraftSchedule(t, t.text, { inQueue: true });
              if (HL.topic === t) shouldLoad = true;
              toast(tc('hl.composer.localNoExternal', external.map(function (id) { return hlIdentity(id, t.id)?.name || id; }).join(tc('hl.common.sepList'))));
              return;
            }
            body.visibility = 'local';
          }
          let sent;
          try {
            const revision = await hlDraftRevision(t, slot);
            sent = await hlSendDraftPayload(t.id, body, revision, picked.directories);
          } catch (error) {
            if (hlClearDeletedDraftTarget(t, slot, sendFloor)) await hlDraftSchedule(t, t.text, { inQueue: true });
            else if (scheduled && slot.edit === edit && edit === editBeforeQueue) await hlDraftSchedule(t, t.text, { inQueue: true });
            if (HL.topic === t) shouldLoad = true;
            hlFail(error);
            return;
          }
          if (sent.draft) {
            slot.revision = sent.draft.revision;
            if (slot.edit === edit) {
              slot.replyTo = null;
              slot.quote = null;
              slot.refs = [];
            }
          } else delete slot.revision;
          if (slot.edit === edit) {
            hlDropComposeRefs(t.id, sendRefs.map(function (ref) { return ref.id; }));
            slot.text = t.text = '';
            t.attach = [];
            t.topicRefs?.clear();
            if (sent.draft) {
              hlRestoreDraftAttachments(t.id, sent.draft);
              hlDraftUpsertLocal(t.id, '', sent.draft.revision, null, null, []);
            }
            if (HL.topic === t) {
              if (sendFloor && (HU.floor?.mid || HU.floor?.thread) === body.replyTo) HU.floor = null;
              else if (sendQuote && HU.quote === sendQuote) HU.quote = '';
              HU.composeLocal = false;
              hlComposerLoad();
              shouldLoad = true;
            }
          }
          if (HL.topic === t && hlEffectiveMain(t.id) !== HL_CONVERSATION.id) hlRevealStream(t.id);
        } finally {
          slot.sending = false;
          hlMarkTopicSending(t.id, false);
        }
      });
    } catch (error) {
      hlMarkTopicSending(t.id, false);
      throw error;
    }
  }).finally(function () {
    if (shouldLoad && HL.topic === t) hlComposerLoad();
  });
}
function hlSaveComposerText(input, text) {
  const draft = hlComposerDraft();
  if (hlComposerSending(draft)) return;
  if (draft) {
    draft.text = text;
    hlDraftSchedule(draft, text);
    if (HL.topic === draft) {
      let hint = hlComposerRoutingState(draft, HU.floor, HU.quote, text);
      if (HU.composeLocal && !hint?.canToggle) {
        HU.composeLocal = false;
        hint = hlComposerRoutingState(draft, HU.floor, HU.quote, text);
      }
      const nextSig = hint?.sig || '';
      if (nextSig !== HL_COMPOSER_HINT_SIG) {
        HL_COMPOSER_HINT_SIG = nextSig;
        hlDrawSoon();
      }
    }
  } else if (input === HL_COMPOSE_INPUT) {
    HU.newText = text;
    localStorage.setItem('hostlet.newDraft', hlSerializeTopicMarks(text, null, true));
  }
}
function hlAddDraftAttachment(topicOrId, input, attachment) {
  const topicId = typeof topicOrId === 'string' ? topicOrId : topicOrId?.id;
  if (!topicId) return;
  const live = HL.topic?.id === topicId ? HL.topic : null;
  if (live && !hlComposerSending(live) && !hlDraftWrites.has(topicId)) {
    live.attach.push(attachment);
    hlStageDraftAttachments(topicId, [attachment], (hlDraftSlot(live).revision ?? 0) + 1);
    hlInsert(input, hlFileMark(attachment.name) + ' ', null);
    return;
  }
  hlDraftFlushTopic(topicId);
  return hlDraftWrite(topicId, async function () {
    if (hlTopicSending(topicId)) {
      hlAddDraftAttachment(topicId, input, attachment);
      return;
    }
    const active = HL.topic?.id === topicId ? HL.topic : null;
    if (active) {
      active.attach.push(attachment);
      hlStageDraftAttachments(topicId, [attachment], (hlDraftSlot(active).revision ?? 0) + 1);
      hlInsert(input, hlFileMark(attachment.name) + ' ', null);
      return;
    }
    const mark = hlFileMark(attachment.name) + ' ';
    for (let attempt = 0; attempt < 3; attempt++) {
      if (hlTopicSending(topicId)) {
        hlAddDraftAttachment(topicId, input, attachment);
        return;
      }
      const latest = await hlFetch('GET', webApiPath('/api/topics/:id/draft', { id: topicId }));
      if (hlTopicSending(topicId)) {
        hlAddDraftAttachment(topicId, input, attachment);
        return;
      }
      const revision = latest?.revision ?? 0;
      const nextText = (latest?.text || '') + mark;
      const replyTo = latest?.replyTo && !HL_DELETED.has(latest.replyTo) ? latest.replyTo : null;
      const quote = !replyTo && latest?.quote && !HL_DELETED.has(latest.quote) ? latest.quote : null;
      const refs = Array.isArray(latest?.refs) ? latest.refs.slice() : [];
      hlStageDraftAttachments(topicId, [attachment], revision + 1);
      const saved = await hlFetch('PUT', webApiPath('/api/topics/:id/draft', { id: topicId }), {
        revision: revision, text: nextText, replyTo: replyTo, quote: quote, refs: refs,
      });
      if (!saved?.conflict) {
        hlDraftUpsertLocal(topicId, nextText, saved.revision, saved.replyTo ?? replyTo, saved.quote ?? quote, Array.isArray(saved.refs) ? saved.refs : refs);
        render(true);
        return;
      }
    }
  }).catch(hlFail);
}
/* FileList and DataTransferItem can refer to different representations of the same pasted image.
   Resolve one readable payload before posting anything. An upload failure must not retry the upload. */
async function hlReadDraftFile(source) {
  const name = source.file?.name || 'pasted';
  let failure;
  for (const file of [source.file, ...(source.paste?.images || [])]) {
    if (!file) continue;
    try {
      const bytes = await file.arrayBuffer();
      if (source.paste && !bytes.byteLength) continue;
      let filename = file.name || name;
      if (source.paste && !filename.includes('.')) {
        if (file.type === 'image/png') filename += '.png';
        if (file.type === 'image/jpeg') filename += '.jpg';
      }
      return { name: filename, bytes };
    } catch (error) { failure ??= error; }
  }
  if (source.paste?.time != null) {
    try {
      const image = await PLATFORM.pasteImage(source.paste.time);
      if (image?.bytes.byteLength) return { name: image.type === 'image/jpeg' ? 'pasted.jpg' : 'pasted.png', bytes: image.bytes };
    } catch (error) { failure ??= error; }
  }
  hlReport('file', 'read ' + name + ' → ' + (failure?.name || '') + ' ' + (failure?.message || failure || 'no image data'));
  throw new Error(tc('hl.common.fileUnreadable', name));
}
async function hlStoreDraftFile(topicId, source) {
  const original = source.url || source.path;
  const knownTopic = source.paste && hlTopic(topicId);
  if (original && !webAway(topicId)) {
    try {
      return await hlFetch('POST', webApiPath('/api/topics/:id/attachments/reference', { id: topicId }), { source: original });
    } catch (error) {
      if (!source.file || ![403, 404].includes(error.status)) throw error;
    }
  }
  const { name, bytes } = source.bytes ? source : await hlReadDraftFile(source);
  if (knownTopic) {
    const target = hlTopic(topicId);
    if (!target || target.deletedAt != null || target.archivedAt != null) return;
  }
  return hlRequest('POST', webApiPath('/api/topics/:id/attachments', { id: topicId }, { name }),
    { headers: { 'content-type': 'application/octet-stream' }, body: bytes });
}
async function hlAddComposerFiles(input, sources) {
  if (!sources.length || hlComposerSending(HL.topic)) return;
  const cant = HL.topic && hlCant(HL.topic.id, 'messages.upload');
  if (cant) return toast(cant);
  const put = function (t) {
    const topicId = t.id;
    return Promise.all(sources.map(function (source) {
      return hlStoreDraftFile(topicId, source).then(function (attachment) {
        if (attachment) return hlAddDraftAttachment(topicId, input, attachment);
      });
    })).catch(hlFail);
  };
  if (HL.topic) return put(HL.topic);
  // Do not create a topic for an unreadable paste, or redirect a late paste into a different draft.
  if (sources.length === 1 && sources[0].paste && !sources[0].path) {
    const parent = HU.newParent, from = HU.newFrom;
    try { sources = [await hlReadDraftFile(sources[0])]; }
    catch (error) { hlFail(error); return; }
    if (HL.topic || HU.newSending || S.route !== 'chat' || HU.newParent !== parent || HU.newFrom !== from) return;
  }
  const text = document.getElementById(input)?.value ?? HU.newText;
  return hlStartComposerTopic(text, put);
}
A.hlAttach = async function (d) {
  const draft = hlComposerDraft(), parent = HU.newParent, from = HU.newFrom;
  if (hlComposerSending(draft)) return;
  try {
    const remote = draft && webAway(draft.id);
    const sources = await hlPickFileSources({ title: tc('hl.pdl.s163'), multiple: true,
      ...(remote ? { bytes: true, accept: 'image/png,image/jpeg,image/webp,image/gif' } : {}) });
    if (hlComposerDraft() !== draft || hlComposerSending(draft) || (!draft && (HU.newParent !== parent || HU.newFrom !== from))) return;
    return hlAddComposerFiles(d.input, sources);
  } catch (error) { hlFail(error); }
};
/* Browser File objects normally expose bytes. A native file path is used only when the actual transfer carries one. */
function hlTransferredFileSources(transfer, trusted) {
  const local = trusted && webLocalConsole();
  return Array.from(transfer.files || [], function (file) {
    return { file: file, ...(local && typeof file.path === 'string' && file.path ? { path: file.path } : {}) };
  });
}
A.hlComposerDir = function (d) {
  const draft = hlComposerDraft(), parent = HU.newParent, from = HU.newFrom;
  if (hlComposerSending(draft)) return;
  return hlDirPick(tc('hl.composer.pickDir'), function (path) {
    const el = document.getElementById(d.input);
    if (!el || el.disabled || hlComposerDraft() !== draft || hlComposerSending(draft)) return;
    if (!draft && (HU.newParent !== parent || HU.newFrom !== from)) return;
    if (hlDirectoryMarks(el.value).some(function (mark) { return mark.path === path; })) {
      focusField(d.input);
      return;
    }
    hlInsert(d.input, hlDirectoryText(path) + ' ', null);
  });
};
/* The same ranges drive the mirror, selection and editing. An attachment mark belongs to a file in the draft. */
function hlDraftMarks(draft, text) {
  const refs = hlTopicMarks(draft, text).concat(hlDirectoryMarks(text));
  const mentions = hlMentionMarks(text)
    .filter(function (mark) { return !refs.some(function (ref) { return ref.start < mark.end && mark.start < ref.end; }); });
  const combined = refs.concat(mentions);
  const attachments = hlAttachmentSpans((draft?.attach || []).map(function (a) { return a.path; }), text)
    .filter(function (file) { return !combined.some(function (mark) { return mark.start < file.end && file.start < mark.end; }); });
  return combined.concat(attachments).sort(function (a, b) { return a.start - b.start; });
}
/* Remove references to dropped files. Text just inserted into the selection is kept literally. */
function hlRemoveAttachments(draft, el, removed, text, caret, insertedFrom = caret) {
  if (hlComposerSending(draft)) return;
  const files = draft.attach.map(function (a) { return a.path; });
  let from = 0, nextCaret = caret, result = '';
  for (const mark of hlDraftMarks(draft, text)) {
    if (mark.kind !== 'attachment' || !removed.has(mark.index) || (insertedFrom < caret && mark.start < caret && insertedFrom < mark.end)) continue;
    const end = mark.end + (text[mark.end] === ' ' ? 1 : 0);
    if (caret != null && mark.start < caret) nextCaret -= Math.min(end, caret) - mark.start;
    result += text.slice(from, mark.start);
    from = end;
  }
  draft.attach = draft.attach.filter(function (_, i) { return !removed.has(i); });
  draft.text = result + text.slice(from);
  el.value = draft.text;
  if (caret != null) el.setSelectionRange(nextCaret, nextCaret);
  hlComposerPickerClose(el.id);
  const topic = HL.topic;
  const removedPaths = new Set(Array.from(removed, function (index) { return files[index]; }));
  const cached = hlReadCachedAttachments(topic.id);
  hlAttachKeep(topic.id, cached.filter(function (file) { return !removedPaths.has(file.path); }));
  hlDraftSchedule(topic, draft.text);
  render(true);
}
A.hlAttachDrop = function (d) {
  const el = document.getElementById(d.input), draft = hlComposerDraft(d.input);
  const i = draft.attach.findIndex(function (a) { return a.path === d.path; }); if (i < 0) return;
  hlRemoveAttachments(draft, el, new Set([i]), el.value, null);
};
/* A click lands after the mark. A selection that ends inside one includes it whole when cut or replaced. */
function hlDraftMarkSelection(el) {
  const start = el.selectionStart, end = el.selectionEnd, marks = hlDraftMarks(hlComposerDraft(el.id), el.value);
  const first = marks.find(function (m) { return m.start < start && start < m.end; });
  const last = start === end ? first : marks.find(function (m) { return m.start < end && end < m.end; });
  const from = first ? (start === end ? first.end : first.start) : start;
  if (first || last) el.setSelectionRange(from, last ? last.end : end, el.selectionDirection);
  return marks;
}
function hlComposerSelection(e) {
  const el = e.target;
  if (!hlIsComposer(el.id)) return;
  hlDraftMarkSelection(el);
  hlComposerPickerCheckCaret(el);
}
document.addEventListener('click', hlComposerSelection);
document.addEventListener('select', hlComposerSelection);
function hlSelectedAttachments(marks, from, to) {
  return new Set(marks.filter(function (m) { return from < to && m.kind === 'attachment' && m.start < to && from < m.end; })
    .map(function (m) { return m.index; }));
}
function hlReplaceComposerRange(el, from, to, insert, removed) {
  const draft = hlComposerDraft(el.id), text = el.value;
  const next = text.slice(0, from) + insert + text.slice(to), caret = from + insert.length;
  if (removed.size) return hlRemoveAttachments(draft, el, removed, next, caret, from);
  el.value = next;
  el.setSelectionRange(caret, caret);
  hlSaveComposerText(el.id, next);
  hlPaintDraftMarks(el);
  hlComposerPickerClose(el.id);
}
function hlComposerCopy(e) {
  const el = e.target;
  if (!hlIsComposer(el.id)) return;
  if (e.type === 'cut' && hlComposerSending(hlComposerDraft(el.id))) { e.preventDefault(); return; }
  const marks = hlDraftMarkSelection(el);
  const start = el.selectionStart, end = el.selectionEnd, text = el.value.slice(start, end);
  if (!e.clipboardData) return;
  const removed = e.type === 'cut' ? hlSelectedAttachments(marks, start, end) : null;
  if (!text.includes(HL_MENTION_MARK) && !removed?.size) return;
  e.preventDefault();
  e.clipboardData.setData('text/plain', hlStripMentionMarks(text));
  if (removed) hlReplaceComposerRange(el, start, end, '', removed);
}
document.addEventListener('copy', hlComposerCopy);
document.addEventListener('cut', hlComposerCopy);
function hlReplaceDraftSelection(e, text, marks, stripMentionMarks) {
  const el = e.target, from = el.selectionStart, to = el.selectionEnd;
  const removed = hlSelectedAttachments(marks, from, to);
  if (!stripMentionMarks && !removed.size) return;
  e.preventDefault();
  hlReplaceComposerRange(el, from, to, stripMentionMarks ? hlStripMentionMarks(text) : text, removed);
}
function hlComposerBeforeInput(e) {
  const el = e.target;
  if (!hlIsComposer(el.id) || e.isComposing) return;
  if (hlComposerSending(hlComposerDraft(el.id))) { if (e.cancelable) e.preventDefault(); return; }
  if (e.inputType.startsWith('insert')) {
    const marks = hlDraftMarkSelection(el), text = e.inputType === 'insertLineBreak' ? '\n' : e.data;
    if (e.cancelable && text != null) hlReplaceDraftSelection(e, text, marks);
    return;
  }
  const backward = e.inputType === 'deleteContentBackward';
  if ((!backward && e.inputType !== 'deleteContentForward') || !e.cancelable) return;
  const text = el.value, start = el.selectionStart, end = el.selectionEnd;
  const marks = hlDraftMarks(hlComposerDraft(el.id), text);
  let from = start, to = end, hitMark = false;
  for (const m of marks) {
    const after = m.end + (text[m.end] === ' ' ? 1 : 0);
    const hit = start !== end ? m.start < end && start < m.end
      : backward ? m.start < start && start <= after : m.start <= start && start < m.end;
    if (hit) { hitMark = true; from = Math.min(from, m.start); to = Math.max(to, after); }
  }
  if (!hitMark) return;
  e.preventDefault();
  hlReplaceComposerRange(el, from, to, '', hlSelectedAttachments(marks, from, to));
}
document.addEventListener('beforeinput', hlComposerBeforeInput);
document.addEventListener('compositionstart', function (e) {
  const el = e.target;
  if (!hlIsComposer(el.id)) return;
  const marks = hlDraftMarkSelection(el), from = el.selectionStart;
  const removed = hlSelectedAttachments(marks, from, el.selectionEnd);
  if (!removed.size) return;
  const draft = hlComposerDraft(), before = el.value;
  /* Wait for the native composition to commit before changing the textarea. */
  el.addEventListener('compositionend', function () {
    if (hlComposerDraft() === draft && el.value !== before) hlRemoveAttachments(draft, el, removed, el.value, el.selectionEnd, from);
  }, { once: true });
});
// Offer navigation to the candidate list before moving across draft marks.
KEY_FNS.push(function (e) { return hlComposerPickerKey(e); });   /* defined with the composer's picker, further on */
KEY_FNS.push(function (e) {
  const el = e.target, left = e.key === 'ArrowLeft';
  if (!hlIsComposer(el.id) || e.isComposing || e.metaKey || e.ctrlKey || e.altKey || (!left && e.key !== 'ArrowRight')) return false;
  hlComposerPickerClose(el.id);
  const start = el.selectionStart, end = el.selectionEnd, backward = el.selectionDirection === 'backward';
  if (start !== end && !e.shiftKey) return false;
  const caret = backward ? start : end, anchor = backward ? end : start;
  const mark = hlDraftMarks(hlComposerDraft(el.id), el.value).find(function (m) {
    return left ? m.start < caret && caret <= m.end : m.start <= caret && caret < m.end;
  });
  if (!mark) return false;
  e.preventDefault();
  const next = left ? mark.start : mark.end;
  if (e.shiftKey) el.setSelectionRange(Math.min(anchor, next), Math.max(anchor, next), next < anchor ? 'backward' : 'forward');
  else el.setSelectionRange(next, next);
  return true;
});

/* The mirror paints draft marks and the temporary tail. The textarea keeps only the editable draft. */
function hlPaintDraftMarks(el) {
  const marks = hlDraftMarks(hlComposerDraft(el.id), el.value).map(function (mark) {
    return mark.kind === 'mention' ? { ...mark, color: whoInfo(mark.member.id).color } : mark;
  });
  paintDraftMirror(el, marks, hlPluginDraftPreview(el.id));
}
function hlPaintActiveDraft() {
  const el = document.getElementById(HL_COMPOSE_INPUT); if (el) hlPaintDraftMarks(el);
}
onRender(hlPaintActiveDraft);
treeMatch('#' + HL_COMPOSE_INPUT, function (el) { const mirror = draftMirror(el); if (mirror) draftMirrorSize(el, mirror); }, true);
document.addEventListener('scroll', function (e) {
  const el = e.target; if (!hlIsComposer(el.id)) return;
  const mirror = draftMirror(el); if (mirror) draftMirrorScroll(el, mirror);
}, true);
/* Read the items during dispatch. After the first await the paste data store is protected. */
function hlComposerPaste(e) {
  const el = e.target, clip = e.clipboardData;
  if (!hlIsComposer(el.id) || !clip) return;
  const draft = hlComposerDraft(el.id);
  if (el.disabled || hlComposerSending(draft) || hlTopic(draft?.id)?.archivedAt != null) { e.preventDefault(); return; }
  const sources = hlTransferredFileSources(clip, e.isTrusted);
  const images = new Set();
  let hint = Array.from(clip.types || []).some(function (type) { return type.startsWith('image/'); });
  if (sources.length <= 1) {
    for (const item of clip.items || []) {
      if (item.kind !== 'file' || (item.type && !item.type.startsWith('image/'))) continue;
      if (item.type) hint = true;
      try {
        const file = item.getAsFile();
        if (file && (!file.type || file.type.startsWith('image/'))) images.add(file);
      } catch { /* A protected item may still have a readable FileList entry. */ }
    }
    if (!sources.length) for (const file of images) sources.push({ file });
  }
  const text = !sources.length && clip.getData('text/plain');
  if (!sources.length && (text || !hint)) {
    if (text) hlReplaceDraftSelection(e, text, hlDraftMarkSelection(el), text.includes(HL_MENTION_MARK));
    return;
  }
  e.preventDefault();
  if (!sources.length) sources.push({});
  if (sources.length === 1) {
    const source = sources[0], type = source.file?.type;
    // A file URL from a messenger can have neither an extension nor a MIME type.
    if (!type || type.startsWith('image/') || hint) {
      images.delete(source.file);
      source.paste = { images: [...images], time: e.isTrusted ? e.timeStamp : null };
    }
  }
  return hlAddComposerFiles(el.id, sources);
}
document.addEventListener('paste', hlComposerPaste);
onStart('boot', function () {
  document.addEventListener('dragover', function (e) { if (S.route === 'chat' && e.dataTransfer && [].indexOf.call(e.dataTransfer.types, 'Files') >= 0) e.preventDefault(); });
  document.addEventListener('drop', function (e) {
    if (S.route !== 'chat' || !e.dataTransfer || !e.dataTransfer.files.length) return;
    e.preventDefault();
    if (hlComposerSending(HL.topic)) return;
    if (HL.topic && typeof hlRevealComposer === 'function') hlRevealComposer(HL.topic.id);
    hlAddComposerFiles(HL_COMPOSE_INPUT, hlTransferredFileSources(e.dataTransfer, e.isTrusted));
  });
});
/* Two ways to answer a message. Both edit the same channel draft and only update its delivery target. */
function hlSyncDraftTarget(t) {
  if (!t || hlComposerSending(t)) return;
  const slot = hlDraftSlot(t);
  const nextReply = HU.floor ? (HU.floor.mid || HU.floor.thread || null) : null;
  const nextQuote = !nextReply && HU.quote ? HU.quote : null;
  if ((slot.replyTo || null) === nextReply && (slot.quote || null) === nextQuote) return;
  const refs = HL.topic === t ? hlComposeRefs(t.id) : (slot.refs || []);
  if (!t.text && !refs.length && !slot.replyTo && !slot.quote) return;
  hlDraftSchedule(t, t.text, { immediate: true });
}
function hlDropDeletedDraftTarget(topicOrId) {
  const topic = topicOrId && typeof topicOrId === 'object' ? topicOrId : null;
  const topicId = topic ? topic.id : topicOrId;
  if (!topicId) return;
  const initialSlot = topic && hlDraftSlot(topic);
  const initialEdit = initialSlot?.edit;
  const clearedReply = initialSlot?.replyTo || null;
  const clearedQuote = initialSlot?.quote || null;
  if (topic && !hlComposerSending(topic) && !hlDraftWrites.has(topicId)) {
    hlSyncDraftTarget(topic);
    return;
  }
  return hlDraftWrite(topicId, async function () {
    const active = HL.topic?.id === topicId ? HL.topic : null;
    if (active) {
      const slot = hlDraftSlot(active);
      if (hlClearDeletedDraftTarget(active, slot, null)) {
        await hlDraftSchedule(active, active.text, { inQueue: true });
      }
      return;
    }
    if (initialSlot && !initialSlot.replyTo && !initialSlot.quote) return;
    for (let attempt = 0; attempt < 3; attempt++) {
      const latest = await hlFetch('GET', webApiPath('/api/topics/:id/draft', { id: topicId }));
      const hasReply = Boolean(latest?.replyTo && (HL_DELETED.has(latest.replyTo) || (clearedReply && latest.replyTo === clearedReply)));
      const hasQuote = Boolean(!latest?.replyTo && latest?.quote && (HL_DELETED.has(latest.quote) || (clearedQuote && latest.quote === clearedQuote)));
      if (!hasReply && !hasQuote) return;
      const revision = latest?.revision ?? 0;
      const text = latest?.text || '';
      const replyTo = hasReply ? null : (latest?.replyTo || null);
      const quote = hasQuote ? null : (!replyTo && latest?.quote ? latest.quote : null);
      const refs = Array.isArray(latest?.refs) ? latest.refs.slice() : [];
      const saved = await hlFetch('PUT', webApiPath('/api/topics/:id/draft', { id: topicId }), {
        revision: revision, text: text, replyTo: replyTo, quote: quote, refs: refs,
      });
      if (!saved?.conflict) {
        if (initialSlot && (initialSlot.revision ?? 0) <= saved.revision) {
          initialSlot.revision = saved.revision;
          if (initialSlot.edit === initialEdit) {
            initialSlot.replyTo = saved.replyTo ?? null;
            initialSlot.quote = saved.quote ?? null;
            initialSlot.refs = Array.isArray(saved.refs) ? saved.refs.slice() : refs;
          }
        }
        hlDraftUpsertLocal(topicId, text, saved.revision, saved.replyTo ?? replyTo, saved.quote ?? quote, Array.isArray(saved.refs) ? saved.refs : refs);
        render(true);
        return;
      }
    }
  }).catch(function () {});
}
function hlSetReplyTarget(mid) {
  const t = HL.topic, m = t && t.messages.find(function (x) { return x.id === mid; });
  if (!t || !m || hlComposerSending(t) || hlTopicViewSpec(t.id)?.composer === false) return;
  hlComposerPickerClose();
  HU.quote = '';
  HU.composeLocal = false;
  HU.floor = { thread: hlFloorKeyOf(m), mid: mid };
  return t;
}
function hlOpenReply(mid) {
  const t = hlSetReplyTarget(mid);
  if (!t) return;
  hlSyncDraftTarget(t);
  if (typeof hlRevealComposer === 'function') hlRevealComposer(t.id);
  render(true);
  if (typeof hlFocusComposer === 'function') hlFocusComposer();
  else focusField(HL_COMPOSE_INPUT);
}
A.hlReply = function (d) { hlOpenReply(d.mid); };
A.hlFloorClear = function () {
  if (hlComposerSending(HL.topic)) return;
  HU.floor = null;
  HU.composeLocal = false;
  hlComposerPickerClose();
  hlSyncDraftTarget(HL.topic);
  render(true);
  focusField(HL_COMPOSE_INPUT);
};
A.hlQuote = function (d) {
  if (hlComposerSending(HL.topic)) return;
  hlComposerPickerClose();
  HU.floor = null;
  HU.quote = d.mid;
  HU.composeLocal = false;
  hlSyncDraftTarget(HL.topic);
  render(true);
  focusField(HL_COMPOSE_INPUT);
};
A.hlQuoteClear = function () {
  if (hlComposerSending(HL.topic)) return;
  HU.quote = '';
  HU.composeLocal = false;
  hlSyncDraftTarget(HL.topic);
  render(true);
  focusField(HL_COMPOSE_INPUT);
};
A.hlCopy = function (d) {
  const t = HL.topic, m = t && t.messages.find(function (x) { return x.id === d.mid; });
  const live = !m && t && d.mid ? t.live[d.mid] : null;
  const text = m ? hlStripMentionMarks(m.content) : live ? (live.parts || []).filter(function (p) { return p.type === 'text'; }).map(function (p) { return p.text.trim(); }).filter(Boolean).join('\n\n') : '';
  copyText(text);
};
A.streamLatest = function () { streamScrollTo(null); };
A.hlCopyId = function (d, el) { copyText(d.mid, el); };
A.hlMsgDelete = function (d) {
  const t = HL.topic, m = t?.messages.find(function (x) { return x.id === d.mid; }) || (typeof hlPartFindMessage === 'function' ? hlPartFindMessage(d.mid) : null);
  if (!m) return;
  let text = tc('hl.msg.delBase');
  if (t?.id === m.topicId && t.messages.concat(Object.values(t.live)).some(function (x) { return x.thread === m.id; })) text += (S.lang === 'en' ? ' ' : '') + tc('hl.msg.delKeepFloor');
  const warn = typeof hlPartDeleteWarning === 'function' ? hlPartDeleteWarning(m) : '';
  if (warn) text += (S.lang === 'en' ? ' ' : '') + warn;
  dialog({ title: tc('hl.msg.delConfirmTitle'), text: text, ok: tc('hl.common.delete'), danger: true, on: function () {
    return hlFetch('DELETE', webApiPath('/api/messages/:id', { id: m.id })).then(hlMsgRemoved);
  } });
};
let HL_JUMP_TOKEN = 0, HL_JUMP = null;
function hlCancelMessageJump() {
  HL_JUMP_TOKEN++;
  HL_JUMP?.controller.abort();
  HL_JUMP = null;
  cancelMessageScroll();
}
NAV_RESET.push(function (o) { if (!o.popupsOnly && HL_JUMP?.off == null) hlCancelMessageJump(); });
function hlJumpCurrent(job) { return job.token === HL_JUMP_TOKEN && HL.topic === job.topic && S.route === 'chat'; }
function hlClearMessageAddress() {
  if (!HL.topic?.addressMid) return;
  delete HL.topic.addressMid;
  navHash();
}
function hlMessageIn(t, mid) { return mid ? (t.messages.find(function (m) { return m.id === mid; }) || t.live[mid]) : null; }
function hlJumpUnavailable(job, status) {
  HL_JUMP = null;
  if (job.unavailable) { job.unavailable(); return; }
  const deleted = status ? status === 'deleted' : HL_DELETED.has(job.mid);
  toast(tc(deleted ? 'hl.msg.toastDeleted' : 'hl.msg.toastMissing'));
  hlViewportReadSync();
}
onRender(function () {
  const job = HL_JUMP;
  if (!job?.ready) return;
  job.ready = false;
  /* Let the render finish restoring the stream's previous position before taking it to the target. */
  Promise.resolve().then(function () {
    if (!hlJumpCurrent(job)) return;
    if (job.off == null) {
      job.topic.addressMid = job.mid;
      navHash();
    }
    scrollToMessage(job.mid, function (found, element) {
      if (!hlJumpCurrent(job)) return;
      if (found) {
        HL_JUMP = null;
        job.after?.(element);
        hlViewportReadSync();
      }
      else {
        if (job.off == null) hlClearMessageAddress();
        hlJumpUnavailable(job);
        hlViewportReadSync();
      }
    }, 0, { instant: job.instant, off: job.off });
  });
});

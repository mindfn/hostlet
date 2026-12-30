/* Jumps to a message and the reading position. */
'use strict';
/* Reading-position restore must never re-open a floor folded by config; land on its visible head instead. */
function hlVisibleRestoreTarget(t, mid, off) {
  const plan = hlStreamBuildPlan(t);
  if (plan.byMid.has(mid)) return { mid: mid, off: off };
  const message = hlMessageIn(t, mid);
  const floorHead = (t.chatView || 'floors') === 'floors' && message?.thread && message.thread !== message.id ? message.thread : null;
  if (!floorHead) return null;
  if (plan.byMid.has(floorHead)) return { mid: floorHead, off: 0 };
  if (plan.byMid.has('deleted-head:' + floorHead)) return { mid: 'deleted-head:' + floorHead, off: 0 };
  return null;
}
/* Fixed addresses and in-channel jumps share the same history and floor handling. */
async function hlJumpToMessage(t, mid, opts) {
  hlCancelMessageJump();
  if (opts?.off == null) {
    hlClearMessageAddress();
    if (HL_READING_STREAM?.topic === t) HL_READING_STREAM.restoring = false;
  }
  const job = HL_JUMP = { token: HL_JUMP_TOKEN, topic: t, mid: mid, instant: opts?.instant, off: opts?.off, after: opts?.after, unavailable: opts?.unavailable, controller: new AbortController() };
  const signal = job.controller.signal;
  try {
    const view = t.chatView || 'floors';
    const locate = function () { return hlFetch('GET', webApiPath('/api/topics/:id/messages/:mid/locate', { id: t.id, mid }), undefined, signal); };
    let message = hlMessageIn(t, mid);
    if (!message || (view === 'floors' && message.thread && !message.threadDeleted && !hlMessageIn(t, message.thread))) {
      let loc = await locate();
      if (!hlJumpCurrent(job)) return;
      if (loc.status === 'live' && !hlMessageIn(t, mid)) {
        const state = await hlFetch('GET', webApiPath('/api/topics/:id/state', { id: t.id }), undefined, signal);
        if (!hlJumpCurrent(job)) return;
        const live = state.live.find(function (turn) { return turn.messageId === mid; });
        if (!hlMessageIn(t, mid) && !HL_DELETED.has(mid)) {
          if (live) t.live[mid] = hlMarkDeletedRefs(live);
          else {
            /* The reply may have ended between the location lookup and the live snapshot. */
            loc = await locate();
            if (!hlJumpCurrent(job)) return;
          }
        }
      }
      if (loc.status === 'deleted' || loc.status === 'missing') return hlJumpUnavailable(job, loc.status);
      const seq = view === 'floors' ? (loc.floorSeq ?? loc.seq ?? loc.threadSeq) : loc.seq;
      if (seq != null) {
        const from = Math.max(1, seq - 5);
        /* A loaded head needs only the targeted reply page. Keep the main list cursor intact. */
        if (view !== 'floors' || !loc.thread || !hlMessageIn(t, loc.thread)) {
          const before = Math.max(t.before ?? 0, seq + 1);
          const history = await hlReadMessageRange(t.id, from, before, signal, view);
          if (!hlJumpCurrent(job)) return;
          hlMergeMessageRange(t, history, from);
        }
        if (view === 'floors' && !hlMessageIn(t, mid) && loc.seq != null) {
          const page = await hlFetch('GET', webApiPath('/api/topics/:id/messages', { id: t.id }, { thread: mid, limit: 20, summary: true }), undefined, signal);
          if (!hlJumpCurrent(job)) return;
          hlMergeMessageRange(t, page, t.before ?? from);
        }
      }
      message = hlMessageIn(t, mid);
    }
    if (!message) return hlJumpUnavailable(job);
    const floorHead = view === 'floors' && message.thread && message.thread !== message.id ? message.thread : null;
    if (job.off == null) {
      if (floorHead) { hlRevealFloorWindow(t, floorHead, mid); hlStreamMarkDirty(); }
      const retriesTarget = function (m) { return m.retryOf === mid; };
      if (t.messages.some(retriesTarget) || Object.values(t.live).some(retriesTarget)) t.expandedRetries.add(mid);
      if (S.panelWide) S.panelWide = false;
    } else {
      const target = hlVisibleRestoreTarget(t, mid, job.off);
      if (!target) return hlJumpUnavailable(job);
      job.mid = target.mid;
      job.off = target.off;
    }
    job.ready = true;
    render(true);
  } catch (e) {
    if (hlJumpCurrent(job)) {
      if (job.off != null) hlJumpUnavailable(job);
      else { HL_JUMP = null; hlFail(e); hlViewportReadSync(); }
    }
  }
}
/* A rendered stream keeps its owner until the next paint, even while another topic is loading. */
let HL_READING_STREAM;
function hlFirstTopicFrame(topic) {
  const unavailable = () => document.visibilityState !== 'visible' ? 'hidden'
    : HL.topic !== topic || !hlStreamPlace(topic.id) ? 'unshown' : '';
  const mounted = () => HL_READING_STREAM?.topic === topic && HL_READING_STREAM.el.isConnected;
  const skipped = unavailable();
  if (skipped) return skipped;
  return span('browser.paint', {}, () => new Promise(function (resolve) {
    let frame, task;
    const timeout = setTimeout(() => done('timeout'), 3000);
    function done(outcome) {
      cancelAnimationFrame(frame);
      clearTimeout(task);
      clearTimeout(timeout);
      resolve(outcome);
    }
    function wait() {
      const skipped = unavailable();
      if (skipped) return done(skipped);
      if (!mounted()) { frame = requestAnimationFrame(wait); return; }
      // A task queued from rAF runs after the browser has had a chance to paint this conversation.
      task = setTimeout(function () {
        const skipped = unavailable();
        if (skipped) done(skipped);
        else if (mounted()) done('frame');
        else frame = requestAnimationFrame(wait);
      }, 0);
    }
    frame = requestAnimationFrame(wait);
  }));
}
// Mark the initial rows before any post-render measurements. Let explicit links take precedence below.
PAINT_SYNC.push(function () {
  const topic = HL.topic;
  if (!topic || HL_READING_STREAM?.topic === topic || !hlStreamPlace(topic.id)) return;
  if (topic.reading === undefined) topic.reading = store.get(hlReadingStreamKey(topic.id), null);
  streamMeasureViewport(streamRoot(), topic.reading);
});
function hlReadingStreamKey(id) { return 'reading-message:' + id; }
function hlSaveReadingStream() {
  const visit = HL_READING_STREAM;
  if (!visit || visit.restoring || HL_JUMP?.topic === visit.topic || !visit.el.clientHeight) return;
  const at = streamReadingPosition(visit.el);
  if (at !== undefined) {
    visit.topic.reading = at;
    store.set(hlReadingStreamKey(visit.topic.id), at);
  }
}
beforeRender(function () {
  const visit = HL_READING_STREAM;
  if (!visit || (visit.topic === HL.topic && visit.place === hlStreamPlace(visit.topic.id))) return;
  hlSaveReadingStream();
  if (HL_JUMP?.off != null && HL_JUMP.topic === visit.topic) hlCancelMessageJump();
});
onRender(function () {
  const topic = HL.topic, place = hlStreamPlace(topic?.id), el = place && streamRoot();
  if (!el?.clientHeight) { HL_READING_STREAM = null; return; }
  if (HL_READING_STREAM?.topic === topic && HL_READING_STREAM.place === place) { HL_READING_STREAM.el = el; return; }
  const visit = HL_READING_STREAM = { topic: topic, place: place, el: el, restoring: true };
  queueMicrotask(function () {
    if (!visit.restoring || HL_READING_STREAM !== visit || HL.topic !== topic) return;
    /* The explicit destination is set by the navigation callback after its first paint. */
    if (HL_JUMP?.topic === topic || topic.addressMid) { visit.restoring = false; hlViewportReadSync(); return; }
    const at = topic.reading === undefined ? store.get(hlReadingStreamKey(topic.id), null) : topic.reading;
    if (at?.mid && Number.isFinite(at.off) && visit.el.querySelector && streamMessage(visit.el, at.mid)) {
      streamScrollTo(at);
      visit.restoring = false;
      hlViewportReadSync();
      return;
    }
    const latest = function () { streamScrollTo(null); visit.restoring = false; hlViewportReadSync(); };
    if (!at?.mid || !Number.isFinite(at.off)) return latest();
    hlJumpToMessage(topic, at.mid, { off: at.off, after: function () { visit.restoring = false; hlViewportReadSync(); }, unavailable: latest });
  });
});
function hlCancelReadingRestore(e) {
  const visit = HL_READING_STREAM;
  if (!visit?.restoring) return;
  if (e.type === 'keydown') {
    if (typeof isScrollKey === 'function' ? !isScrollKey(e) : true) return;
  } else if (e.target !== visit.el && !visit.el?.contains?.(e.target)) {
    return;
  }
  visit.restoring = false;
  if (HL_JUMP?.off != null && HL_JUMP.topic === visit.topic) hlCancelMessageJump();
  hlViewportReadSync();
}
['wheel', 'touchstart', 'pointerdown', 'keydown'].forEach(function (type) {
  document.addEventListener(type, hlCancelReadingRestore, { capture: true, passive: true });
});
document.addEventListener('scrollend', function (e) { if (e.target === HL_READING_STREAM?.el) hlSaveReadingStream(); }, true);
window.addEventListener('pagehide', hlSaveReadingStream);
A.msgJump = function (d) {
  const t = HL.topic, id = d.t || t?.id;
  if (!id || !d.mid) return;
  if (id !== t?.id || S.route !== 'chat') return hlOpen(webAddress(id, d.mid));
  hlCancelTopicOpen();
  return hlJumpToMessage(t, d.mid);
};

/* Background jobs console view: pure explicit ui contract, zero shell global references. */
const PAGE_SIZE = 20;
const TONES = { starting: 'info', running: 'run', completed: 'ok', failed: 'danger', canceled: 'warn' };
const STATE_KEYS = { starting: 'jStarting', running: 'jRunning', completed: 'jCompleted', failed: 'jFailed', canceled: 'jCanceled' };

function isActive(job) {
  return !!job && (job.status === 'starting' || job.status === 'running');
}

function liveSig(job) {
  return job ? [job.id, job.status || '', job.startedAt || 0, job.readyAt ?? '', job.note || '', job.command || ''].join('|') : '';
}

export default function (ui) {
  const byTopic = new Map();
  const jobRow = ui.keyed('job');
  const jobSnap = new Map();
  let lastTopic = '';
  let lastHistory = false;
  let lastRunningCount = 0;
  let navGen = 0;
  let runGen = 0;
  let locateGen = 0;

  function stateOf(topicId, create = false) {
    if (!topicId) return null;
    let st = byTopic.get(topicId);
    if (!st && create) {
      st = { jobs: [], liveByMessage: new Map(), pages: 0, before: null, reading: null, loaded: false };
      byTopic.set(topicId, st);
    }
    return st || null;
  }

  function invalidateTopicRun(topicId, resetNav = false) {
    if (resetNav) navGen++;
    runGen++;
    locateGen++;
    const st = stateOf(topicId);
    if (!st) return;
    st.reading = null;
    if (resetNav) {
      st.pages = 0;
      st.before = null;
    }
  }

  function currentTopicId() {
    const r = ui.route();
    return r.route === 'chat' && r.topicId ? r.topicId : '';
  }

  function jobState(job) {
    if (job.status === 'running' && job.readyAt != null) return ui.t('jReady');
    if (job.status === 'canceled' && job.stopped) return ui.t('stopped');
    return ui.t(STATE_KEYS[job.status] || 'jRunning');
  }

  function normalizeJobMessage(job) {
    if (job.messageDeleted || (job.messageId && ui.isMessageDeleted(job.messageId))) {
      job.messageDeleted = true;
      delete job.address;
    }
    return job;
  }

  function syncJobRows(jobs) {
    const seen = new Set();
    for (const job of jobs || []) {
      const k = String(job.id);
      const snap = JSON.stringify(job);
      seen.add(k);
      if (jobSnap.get(k) !== snap) {
        jobSnap.set(k, snap);
        jobRow.touch(k);
      }
    }
    for (const k of Array.from(jobSnap.keys())) {
      if (!seen.has(k)) {
        jobSnap.delete(k);
        jobRow.touch(k);
      }
    }
  }

  function syncLiveMessages(topicId, prevLive, nextLive) {
    const mids = new Set([...(prevLive?.keys() || []), ...(nextLive?.keys() || [])]);
    for (const mid of mids) {
      if (liveSig(prevLive?.get(mid)) !== liveSig(nextLive?.get(mid))) {
        ui.touchMessage(topicId, mid);
      }
    }
  }

  function syncAndRender(topicId, st, history) {
    const prevLive = st.liveByMessage;
    const nextLive = new Map(
      st.jobs.filter((job) => isActive(job) && job.messageId).map((job) => [job.messageId, job]),
    );
    st.liveByMessage = nextLive;
    syncLiveMessages(topicId, prevLive, nextLive);
    syncJobRows(st.jobs);
    ui.render(history || ui.shown('run') ? ['composer', 'run'] : 'composer');
  }

  function applyChange(st, topicId, change, history) {
    if (!change) return false;
    if (change.op === 'replace') {
      st.jobs = (change.items || [])
        .filter((row) => row && row.topicId === topicId && (history || isActive(row)))
        .map((row) => normalizeJobMessage({ ...row }));
      st.loaded = true;
      return true;
    }
    if (change.op === 'remove') {
      const gone = new Set(change.ids || []);
      if (!gone.size) return false;
      const prevLen = st.jobs.length;
      st.jobs = st.jobs.filter((job) => !gone.has(job.id));
      if (st.before && gone.has(st.before)) st.before = null;
      return st.jobs.length !== prevLen;
    }
    if (change.op !== 'upsert') return false;
    const active = [], finished = [];
    for (const row of st.jobs) {
      if (isActive(row)) active.push(row);
      else if (history) finished.push(row);
    }
    let touched = false;
    for (const raw of change.items || []) {
      if (!raw || raw.topicId !== topicId) continue;
      const job = normalizeJobMessage({ ...raw });
      const ai = active.findIndex((row) => row.id === job.id);
      const fi = finished.findIndex((row) => row.id === job.id);
      if (isActive(job)) {
        if (fi >= 0) finished.splice(fi, 1);
        if (ai >= 0) active[ai] = job;
        else {
          const at = active.findIndex((row) => (row.startedAt || 0) < (job.startedAt || 0));
          if (at < 0) active.push(job);
          else active.splice(at, 0, job);
        }
        touched = true;
      } else {
        if (ai >= 0) { active.splice(ai, 1); touched = true; }
        if (!history) {
          if (fi >= 0) { finished.splice(fi, 1); touched = true; }
          continue;
        }
        if (fi >= 0) {
          finished[fi] = job;
        } else {
          const jobTime = job.endedAt ?? job.startedAt ?? 0;
          const at = finished.findIndex((row) => (row.endedAt ?? row.startedAt ?? 0) <= jobTime);
          if (at < 0) finished.push(job);
          else finished.splice(at, 0, job);
        }
        touched = true;
      }
    }
    if (!touched) return false;
    st.jobs = [...active, ...finished];
    st.loaded = true;
    return true;
  }

  function readJobs(topicId, more = false, target = '', targetActive = null) {
    if (!topicId || ui.signal.aborted) return Promise.resolve(false);
    if (currentTopicId() !== topicId) return Promise.resolve(false);
    const history = ui.shown('run');
    if (!history && (more || target)) return Promise.resolve(false);
    const st = stateOf(topicId, true);
    const previous = st.reading;
    const sameVisit = !!previous && previous.history === history && previous.navGen === navGen && (!history || previous.runGen === runGen);
    if (target && sameVisit && previous.history) {
      previous.target = target;
      previous.targetActive = targetActive;
      return previous.done;
    }
    if (more && (!st.before || (sameVisit && previous))) return sameVisit ? previous.done : Promise.resolve(false);
    const carryTarget = !target && sameVisit && previous.history && previous.target && (!previous.targetActive || previous.targetActive());
    const pages = more ? st.pages + 1 : Math.max(1, st.pages || 0, sameVisit ? (previous.pages || 0) : 0);
    const myNavGen = navGen;
    const myRunGen = runGen;
    const reading = st.reading = {
      history,
      pages: history ? pages : 0,
      navGen: myNavGen,
      runGen: myRunGen,
      target: history ? (target || (carryTarget ? previous.target : '')) : '',
      targetActive: history ? (target ? targetActive : (carryTarget ? previous.targetActive : null)) : null,
      queued: [],
    };
    if (more || history) ui.render('run');
    const path = '/api/jobs?topic=' + encodeURIComponent(topicId) + (history ? '&history=true&limit=' + (PAGE_SIZE + 1) : '');
    const isCurrent = () => !ui.signal.aborted && currentTopicId() === topicId && ui.shown('run') === history && navGen === myNavGen && (!history || runGen === myRunGen);
    const wantTarget = () => !!(reading.target && (!reading.targetActive || reading.targetActive()));
    reading.done = (async () => {
      const jobs = new Map((more ? st.jobs : []).map((row) => [row.id, row]));
      let before = more ? st.before : null;
      let count = more ? st.pages : 0;
      try {
        do {
          const rows = await ui.request('GET', path + (before ? '&before=' + encodeURIComponent(before) : ''));
          if (!isCurrent()) return false;
          if (st.reading !== reading) return st.reading?.done ?? false;
          let finished = 0;
          let last = null;
          for (const row of rows || []) {
            if (row.topicId !== topicId || (!history && !isActive(row))) continue;
            if (!isActive(row)) {
              if (++finished > PAGE_SIZE) break;
              last = row.id;
            }
            jobs.set(row.id, normalizeJobMessage({ ...row }));
          }
          before = finished > PAGE_SIZE ? last : null;
          count++;
        } while (before && (count < reading.pages || (wantTarget() && !jobs.has(reading.target))));
        if (!isCurrent() || st.reading !== reading) return false;
        st.jobs = [...jobs.values()].map(normalizeJobMessage);
        if (history) {
          st.pages = count;
          st.before = before;
        }
        st.loaded = true;
        for (const change of reading.queued) applyChange(st, topicId, change, history);
        return true;
      } catch (error) {
        if (!isCurrent() || st.reading !== reading) return false;
        if (!more && !count && (history || error?.status === 404)) {
          st.jobs = [];
          st.pages = 0;
          st.before = null;
        }
        return false;
      } finally {
        if (st.reading === reading) {
          st.reading = null;
          if (isCurrent()) syncAndRender(topicId, st, history);
        }
      }
    })();
    return reading.done;
  }

  function refreshJobs(change) {
    const topicId = currentTopicId();
    if (!topicId || ui.signal.aborted) return;
    const st = stateOf(topicId);
    const runningCount = ui.topicStatus(topicId)?.runningJobs || 0;
    if (ui.shown('run') || change?.status || st?.liveByMessage?.size || runningCount > 0) {
      return readJobs(topicId, false, '');
    }
  }

  ui.registerTopicIndicator('runningJobs', {
    dot: 'run',
    tip: (count) => ui.t('runningJobs', count),
  });

  ui.registerTopicQuery('job', async ({ topicId, value: jobId, after, active }) => {
    if (!jobId || ui.signal.aborted || (active && !active()) || currentTopicId() !== topicId) return;
    ui.openExecution();
    if (ui.signal.aborted || (active && !active()) || currentTopicId() !== topicId || !ui.shown('run')) return;
    const myLocateGen = ++locateGen;
    const stillActive = () => !ui.signal.aborted && (!active || active()) && locateGen === myLocateGen && currentTopicId() === topicId && ui.shown('run');
    const ok = await readJobs(topicId, false, jobId, stillActive);
    if (!ok || !stillActive()) return;
    ui.highlightRow('run', jobId);
    after?.();
  });

  return {
    models: {
      composer() {
        const topicId = currentTopicId();
        const st = stateOf(topicId);
        if (!topicId || !st?.liveByMessage?.size) return { items: [] };
        const items = [...st.liveByMessage.values()]
          .sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0))
          .map((raw) => {
            const job = normalizeJobMessage(raw);
            const summary = String(job.note?.trim() || job.command || '').replace(/\s+/g, ' ');
            const phase = job.status === 'starting' || job.readyAt != null ? jobState(job) : '';
            const label = phase ? phase + ' · ' + summary : summary;
            const deleted = !!job.messageDeleted || !job.messageId;
            return {
              key: 'job:' + job.id,
              mid: job.messageId || '',
              label,
              live: job.status === 'starting' ? 'spawning' : 'streaming',
              tip: ui.t(deleted ? 'jobInExecution' : 'jumpJob', label),
              address: deleted
                ? ui.topicAddress(topicId) + '?job=' + encodeURIComponent(job.id)
                : ui.topicAddress(topicId, job.messageId),
            };
          });
        return { items };
      },
      msgState(ctx) {
        const topicId = currentTopicId();
        const mid = ctx?.mid;
        const job = topicId && mid ? stateOf(topicId)?.liveByMessage?.get(mid) : null;
        if (!job || !isActive(job)) return { status: null };
        return { status: { signal: 'spin', text: jobState(job), since: job.startedAt } };
      },
      run() {
        const topicId = currentTopicId();
        const st = stateOf(topicId);
        if (!topicId || !st) return { jobs: [], hasJobs: false, moreJobs: false, loadingJobs: false };
        const archived = !!ui.topic()?.archived;
        const rawJobs = st.jobs || [];
        const keys = rawJobs.map((j) => String(j.id));
        const jobs = ui.keyedList(keys, (id) => {
          jobRow.get(id);
          const raw = st.jobs.find((x) => String(x.id) === id);
          if (!raw) return null;
          const j = normalizeJobMessage(raw);
          const running = isActive(j);
          const memberName = ui.member(j.memberId)?.name || j.memberId || '';
          const details = [
            memberName,
            jobState(j),
            j.readyAt != null ? ui.t('readyIn', ui.took(j.readyAt - j.startedAt)) : '',
            running && j.runningFor ? ui.t('runningFor', j.runningFor) : '',
            j.durationMs != null ? ui.t('took', ui.took(j.durationMs)) : '',
            j.code != null ? ui.t('exitCode', j.code) : '',
            j.signal ? ui.t('signal', j.signal) : '',
            j.error,
            j.note,
            j.messageDeleted ? ui.t('doneMsgDeleted') : '',
          ];
          const go = (!j.messageDeleted && (!running || j.messageId) && j.address) || '';
          return {
            id: j.id,
            who: j.memberId,
            title: j.command,
            sub: details.filter(Boolean).join(' · '),
            tone: TONES[j.status] || '',
            canStop: running && !archived,
            go,
            hasGo: !!go,
          };
        });
        return {
          jobs,
          hasJobs: jobs.length > 0,
          moreJobs: !!st.before,
          loadingJobs: !!st.reading,
        };
      },
    },
    actions: {
      moreJobs() {
        return readJobs(currentTopicId(), true, '');
      },
      stopJob(d) {
        if (!d?.id) return;
        return ui.request('POST', '/api/jobs/' + encodeURIComponent(d.id) + '/stop').catch(ui.fail);
      },
    },
    events: {
      background(change) {
        const topicId = currentTopicId();
        if (!topicId || !change || change.scope !== topicId) return;
        const history = ui.shown('run');
        const st = stateOf(topicId, true);
        if (st.reading) {
          st.reading.queued.push(change);
          if (!st.loaded) return;
        }
        if (applyChange(st, topicId, change, history)) {
          syncAndRender(topicId, st, history);
        }
      },
      'message.deleted'(d) {
        if (!d?.id) return;
        let touched = false;
        for (const [topicId, st] of byTopic.entries()) {
          if (d.topicId && topicId !== d.topicId) continue;
          for (const job of st.jobs) {
            if (job.messageId === d.id) {
              job.messageDeleted = true;
              delete job.address;
              jobRow.touch(String(job.id));
              touched = true;
            }
          }
        }
        if (touched) {
          ui.render(ui.shown('run') ? ['composer', 'run'] : 'composer');
        }
      },
      'push.connected'() {
        refreshJobs();
      },
    },
    update() {
      const topicId = currentTopicId();
      const history = !!topicId && ui.shown('run');
      const runningCount = topicId ? (ui.topicStatus(topicId)?.runningJobs || 0) : 0;
      const prevTopic = lastTopic;
      const prevHistory = lastHistory;
      if (topicId !== prevTopic) {
        if (prevTopic) invalidateTopicRun(prevTopic, true);
        else navGen++;
      } else if (prevHistory && !history) {
        invalidateTopicRun(topicId, false);
      }
      if (topicId !== prevTopic || history !== prevHistory || runningCount !== lastRunningCount) {
        const needRead = !!topicId && (
          topicId !== prevTopic
          || (history && !prevHistory)
          || (runningCount > 0 && runningCount !== lastRunningCount && !stateOf(topicId)?.loaded)
        );
        lastTopic = topicId;
        lastHistory = history;
        lastRunningCount = runningCount;
        if (needRead) refreshJobs();
      }
    },
    dispose() {
      navGen++;
      runGen++;
      locateGen++;
      byTopic.clear();
      jobSnap.clear();
    },
  };
}

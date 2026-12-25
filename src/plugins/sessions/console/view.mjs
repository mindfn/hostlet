export default function (ui) {
  const POPUP = 'hl.sessions.adopt';
  const models = {}, actions = {}, inputs = {}, changes = {};
  const t = ui.t;
  const state = {
    topicId: '', data: null,
    selectionGen: 0, opSeq: 0, op: null,
    memberId: '', cwd: '', cwdTouched: false, sessionId: '',
    error: '',
  };

  function resetDraft() {
    state.op = null;
    state.cwd = '';
    state.cwdTouched = false;
    state.sessionId = '';
    state.error = '';
  }

  function sameTopic(topicId) {
    return !!topicId && ui.topic()?.id === topicId && state.topicId === topicId;
  }

  function sameSelection(scope) {
    return !!scope
      && sameTopic(scope.topicId)
      && ui.popIsOpen(POPUP)
      && state.selectionGen === scope.selectionGen;
  }

  function activeOp() {
    return state.op && sameSelection(state.op) ? state.op : null;
  }

  function captureScope(kind, extra) {
    const topicId = ui.topic()?.id || '';
    const member = currentMember(currentData());
    return Object.assign({
      seq: ++state.opSeq,
      kind,
      topicId,
      selectionGen: state.selectionGen,
      memberId: extra?.memberId ?? member?.id ?? '',
      sessionId: extra?.sessionId ?? '',
    }, extra || {});
  }

  function syncSelection(data) {
    const members = data?.members || [];
    if (!members.length) {
      state.memberId = '';
      state.selectionGen++;
      resetDraft();
      if (ui.popIsOpen(POPUP)) ui.closePop(POPUP, true);
      return;
    }
    if (!members.some(function (m) { return m.id === state.memberId; })) {
      const preferred = data.found && members.some(function (m) { return m.id === data.found.memberId; })
        ? data.found.memberId
        : members[0].id;
      state.memberId = preferred;
    }
    if (!state.cwdTouched) {
      const foundCwd = data.found && data.found.memberId === state.memberId ? data.found.cwd : '';
      state.cwd = foundCwd || data.dirs?.[0] || '';
    }
  }

  /* The topic's adoptable sessions, as the host pushes them per topic (who can adopt, their current session, the
     topic's folders and what was last looked for): read once for a topic, then kept in step. */
  const views = ui.resource('topic.sessions', {
    scoped: true, key: function () { return 'view'; },
    read: function (topicId) { return ui.request('GET', '/api/topics/' + encodeURIComponent(topicId) + '/sessions').then(function (data) { return [data]; }); },
  });
  views.hold(function (topicId) { return topicId === ui.topic()?.id && (ui.shown('run') || ui.popIsOpen(POPUP)); });
  views.on(function (items, _change, topicId) {
    if (!items[0] || !sameTopic(topicId)) return;
    state.data = items[0];
    syncSelection(state.data);
    ui.render(['hlSessionsRun', 'hlSessionsAdopt']);
  });
  /* Shown for a topic: what is held for it (asked for once if it is not held yet). */
  function load(topicId) {
    if (!topicId || ui.topic()?.id !== topicId) return;
    const topicChanged = state.topicId !== topicId;
    state.topicId = topicId;
    if (topicChanged) {
      state.data = null;
      state.memberId = '';
      state.selectionGen++;
      resetDraft();
      if (ui.popIsOpen(POPUP)) ui.closePop(POPUP, true);
    }
    return views.load(topicId).then(function () {
      const data = views.list(topicId)[0];
      if (!data || !sameTopic(topicId) || data === state.data) return;
      state.data = data;
      syncSelection(data);
      ui.render(['hlSessionsRun', 'hlSessionsAdopt']);
    }, function (err) {
      if (sameTopic(topicId)) ui.fail(err);
    });
  }

  function currentData() {
    const id = ui.topic()?.id || '';
    return id && state.topicId === id ? state.data : null;
  }

  function currentMember(data) {
    const list = data?.members || [];
    return list.find(function (m) { return m.id === state.memberId; }) || list[0] || null;
  }

  function readInput(id, fallback) {
    const el = document.getElementById(id);
    return el ? el.value : fallback;
  }

  function finishOp(scope) {
    if (state.op?.seq === scope.seq) state.op = null;
  }

  function runFind(cwd) {
    const id = ui.topic()?.id, data = currentData(), member = currentMember(data);
    if (!id || !member || !ui.popIsOpen(POPUP) || activeOp()) return;
    const dir = String(cwd || '').trim();
    state.cwd = dir;
    state.cwdTouched = true;
    if (!dir) {
      state.error = t('needCwd');
      ui.render('hlSessionsAdopt');
      return;
    }
    const scope = captureScope('find', { memberId: member.id });
    state.error = '';
    state.op = scope;
    ui.render('hlSessionsAdopt');
    return ui.request('POST', '/api/topics/' + encodeURIComponent(id) + '/sessions/find', { memberId: member.id, cwd: dir })
      .then(function () {
        finishOp(scope);   /* what was found comes back pushed */
        if (sameSelection(scope)) ui.render('hlSessionsAdopt');
      }, function (err) {
        finishOp(scope);
        if (!sameSelection(scope)) return;
        state.error = err?.message || String(err);
        ui.render('hlSessionsAdopt');
      });
  }

  function runAdopt(memberId, sessionId, fromInput) {
    const id = ui.topic()?.id;
    if (!id || !memberId || !ui.popIsOpen(POPUP) || activeOp()) return;
    const sid = String(sessionId || '').trim();
    if (!sid) {
      state.error = t('needId');
      ui.render('hlSessionsAdopt');
      return;
    }
    const scope = captureScope(fromInput ? 'adoptInput' : 'adoptRow', { memberId, sessionId: sid });
    state.error = '';
    state.op = scope;
    ui.render('hlSessionsAdopt');
    return ui.request('POST', '/api/topics/' + encodeURIComponent(id) + '/sessions/adopt', { memberId, sessionId: sid })
      .then(function () {
        finishOp(scope);
        if (sameSelection(scope)) {
          state.sessionId = '';
          state.error = '';
          ui.closePop(POPUP, true);
        }
        if (sameTopic(scope.topicId)) ui.render(['hlSessionsRun', 'hlSessionsAdopt']);
      }, function (err) {
        finishOp(scope);
        if (!sameSelection(scope)) return;
        state.error = err?.message || String(err);
        ui.render('hlSessionsAdopt');
      });
  }

  models.hlSessionsRun = function () {
    const id = ui.topic()?.id || '';
    if (!id) return { visible: false };
    if (state.topicId !== id) load(id);
    const data = currentData();
    return { visible: !!(data && data.members.length) };
  };

  models.hlSessionsAdopt = function () {
    const id = ui.topic()?.id || '';
    const data = currentData();
    if (!id || !data || !data.members.length) return { visible: false };
    const member = currentMember(data);
    if (!member) return { visible: false };
    const found = data.found && data.found.memberId === member.id ? data.found : null;
    const op = activeOp();
    const finding = op?.kind === 'find';
    const adoptingInput = op?.kind === 'adoptInput';
    const adoptingId = op?.kind === 'adoptRow' ? op.sessionId : '';
    const busy = !!op;
    const memberName = ui.member(member.id)?.name || member.id;   /* names come from the members resource */
    const foundRows = found ? found.sessions.map(function (s) {
      return {
        id: 's:' + s.id,
        title: s.title || s.id,
        memberId: found.memberId,
        sessionId: s.id,
        sub: [s.title && s.id, s.cwd, s.updatedAt ? new Date(s.updatedAt).toLocaleString() : ''].filter(Boolean).join('　· '),
        state: s.topicId ? t('inTopic', ui.topicById(s.topicId)?.title || s.topicId) : s.held ? (s.held.pid ? t('heldPid', s.held.pid) : t('held')) : '',
        canAdopt: !s.topicId,
        busy: adoptingId === s.id,
        disabled: busy,
      };
    }) : [];
    const dirs = data.dirs || [];
    return {
      visible: true,
      error: state.error,
      busy,
      finding,
      adoptingInput,
      memberIds: data.members.map(function (m) { return m.id; }),
      memberId: member.id,
      memberHint: member.sessionId ? t('hasSession', member.sessionId) : t('noSession'),
      cwd: state.cwd,
      cwdHelp: t('cwdHelp', memberName),
      hasMultiDirs: dirs.length > 1,
      hasFound: !!found,
      foundRows,
      foundEmpty: found ? t('foundEmpty', found.cwd) : '',
      sessionId: state.sessionId,
      idHelp: t('idHelp', memberName),
    };
  };

  actions.hlSessOpen = function () {
    const id = ui.topic()?.id;
    if (!id) return;
    state.selectionGen++;
    resetDraft();
    const data = currentData();
    if (data) syncSelection(data);
    else load(id);
    ui.popOpen(POPUP);
  };

  changes.hlSessMember = function (e) {
    const next = e.target?.value || '';
    if (!next || next === state.memberId) return;
    state.memberId = next;
    state.selectionGen++;
    state.op = null;
    state.error = '';
    state.sessionId = '';
    const data = currentData();
    if (data && !state.cwdTouched) {
      const foundCwd = data.found && data.found.memberId === next ? data.found.cwd : '';
      state.cwd = foundCwd || data.dirs?.[0] || '';
    }
    ui.render('hlSessionsAdopt');
  };

  inputs.hlSessCwdInput = function (e) {
    state.cwd = e.target?.value || '';
    state.cwdTouched = true;
  };
  changes.hlSessCwdInput = inputs.hlSessCwdInput;

  actions.hlSessDirMenu = function (_d, el) {
    const dirs = currentData()?.dirs || [];
    if (!dirs.length) return;
    const cur = readInput('hl-sess-cwd', state.cwd).trim();
    ui.openMenu(dirs.map(function (dir) {
      return { label: dir, cur: dir === cur, act: ui.key('hlSessDirPick'), data: { dir } };
    }), el);
  };

  actions.hlSessDirPick = function (d) {
    const dir = d?.dir || '';
    if (!dir) return;
    state.cwd = dir;
    state.cwdTouched = true;
    state.error = '';
    ui.render('hlSessionsAdopt');
  };

  actions.hlSessPickDir = function () {
    if (!ui.popIsOpen(POPUP) || activeOp()) return;
    const scope = captureScope('pickDir');
    if (!scope.topicId || !scope.memberId) return;
    ui.pickDirectory(t('pickDir'), function (path) {
      if (!path || !sameSelection(scope)) return;
      runFind(path);
    });
  };

  actions.hlSessFind = function () {
    return runFind(readInput('hl-sess-cwd', state.cwd));
  };

  inputs.hlSessIdInput = function (e) {
    state.sessionId = e.target?.value || '';
  };
  changes.hlSessIdInput = inputs.hlSessIdInput;

  actions.hlSessAdoptInput = function () {
    const member = currentMember(currentData());
    if (!member) return;
    const sid = readInput('hl-sess-id', state.sessionId);
    state.sessionId = sid;
    return runAdopt(member.id, sid, true);
  };

  actions.hlSessAdopt = function (d) {
    return runAdopt(d.memberId, d.sessionId, false);
  };

  actions.hlSessClear = function () {
    const id = ui.topic()?.id;
    if (!id || !ui.popIsOpen(POPUP)) return;
    const scope = captureScope('clear');
    state.error = '';
    return ui.request('DELETE', '/api/topics/' + encodeURIComponent(id) + '/sessions/found')
      .then(function () {
        if (sameSelection(scope)) ui.render('hlSessionsAdopt');
      }, function (err) {
        if (!sameSelection(scope)) return;
        state.error = err?.message || String(err);
        ui.render('hlSessionsAdopt');
      });
  };

  return {
    models, actions, inputs, changes,
    update() {
      const id = ui.topic()?.id || '';
      if (!id) {
        state.selectionGen++;
        resetDraft();
        if (ui.popIsOpen(POPUP)) ui.closePop(POPUP, true);
        return;
      }
      if (ui.shown('run') || ui.popIsOpen(POPUP)) load(id);
    },
    dispose() {
      state.selectionGen++;
      resetDraft();
      ui.clearPop(POPUP);
    },
  };
}

export default function (ui) {
  const t = ui.t;
  const source = ui.sourceChoices({
    model: 'hlSkillSources',
    openAction: 'hlSkillOpen',
    pickAction: 'hlSkillPick',
    listId: 'hl-sec-skill-sources',
    capPrefix: 'skill:',
    events: ['skills.changed', 'topic.updated'],
    readPath(topicId) { return '/api/topics/' + encodeURIComponent(topicId) + '/skills/conflicts'; },
    pickPath(topicId) { return '/api/topics/' + encodeURIComponent(topicId) + '/skills/conflict'; },
    normalize(raw) { return { items: Array.isArray(raw) ? raw : [] }; },
    itemId(item) { return item.place + ':' + item.name; },
    stateOf(item) {
      return item.choice === 'use-upstream' ? ui.t('stUpstream') : item.choice === 'keep-local' ? ui.t('stKeepLocal') : ui.t('stLocal');
    },
    availableChoices(item) { return Array.isArray(item.availableChoices) ? item.availableChoices : []; },
    pickBody(item, choice) {
      const body = { place: item.place, name: item.name, choice: choice };
      if (choice === 'keep-local') body.upstreamVersion = item.upstreamVersion;
      return body;
    },
  });

  const state = { data: null, texts: {}, q: '', sel: '', reading: null, visible: false };
  function readSkills() {
    if (state.reading) return state.reading;
    state.reading = ui.request('GET', '/api/skills').then(function (r) {
      state.data = r;
      ui.render();
      return r;
    }).finally(function () { state.reading = null; });
    return state.reading;
  }
  function skillSource(skill) {
    if (skill.layer === 'plugin') return t('skillPlugin', skill.plugin);
    if (skill.layer === 'global') return t('skillGlobal');
    return skill.source;
  }
  function items() {
    const sep = ui.tc('hl.common.sepList');
    return (state.data ? state.data.skills : []).map(function (s) {
      const group = t(s.origin === 'builtin' ? 'skillBuiltin' : 'skillCustom');
      const st = [group, skillSource(s)].join(' · ');
      const shadowed = (s.shadowed || []).map(skillSource).join(sep);
      return {
        key: 's:' + s.name, name: s.name, group: group, state: st, title: s.name,
        sub: s.description || t('skillNoDesc'), on: s.enabled, canToggle: true, switchLabel: t('defaultNewTopic'),
        installInfo: shadowed ? st + ' · ' + t('skillShadows', shadowed) : st,
        note: s.file, text: state.texts[s.name] || ''
      };
    });
  }
  function page() {
    const q = state.q.trim().toLowerCase(), all = items(), sel = all.find(function (x) { return x.key === state.sel; }) || null, groups = [];
    all.filter(function (x) { return !q || (x.title + ' ' + x.sub + ' ' + x.name).toLowerCase().indexOf(q) >= 0; }).forEach(function (x) {
      let g = groups.find(function (y) { return y.title === x.group; });
      if (!g) groups.push(g = { title: x.group, items: [] });
      g.items.push(Object.assign({}, x, { cur: x === sel }));
    });
    const extGrp = t('skillCustom'), coreGrp = t('skillBuiltin');
    groups.sort(function (a, b) { return (b.title === extGrp) - (a.title === extGrp) || (a.title === coreGrp) - (b.title === coreGrp); });
    return { title: t('skillsTitle'), help: t('skillsHelp'), canInstallSkill: true, q: state.q, groups: groups, none: !groups.length, picked: !!sel, sel: sel };
  }
  function pick(d) {
    const name = d.k.slice(2);
    state.sel = d.k;
    history.replaceState(null, '', '#skills/' + encodeURIComponent(name));
    ui.render();
    if (state.texts[name]) { d.after?.(); return; }
    ui.request('GET', '/api/skills/' + encodeURIComponent(name)).then(function (s) {
      state.texts[name] = s.text;
      ui.render();
      if (ui.shown?.('skills') && state.sel === d.k) d.after?.();
    }, ui.fail);
  }

  async function hlSkillUploadSource(file) {
    if (file.size > 15 * 1024 * 1024) throw new Error(t('skillUploadTooLarge'));
    if (/\.md$/i.test(file.name)) return { kind: 'upload', filename: file.name, content: await file.text() };
    const reader = new FileReader();
    const encoded = await new Promise(function (resolve, reject) {
      reader.onload = function () { resolve(reader.result.split(',', 2)[1]); };
      reader.onerror = function () { reject(reader.error); };
      reader.readAsDataURL(file);
    });
    return { kind: 'upload', filename: file.name, content: encoded, encoding: 'base64' };
  }
  async function installSkill(source) {
    const send = function (replace) { return ui.request('POST', '/api/skills/install', { source: source, scope: 'global', replace: replace }); };
    const finish = function (result) {
      delete state.texts[result.skill.name];
      if (ui.shown?.('skills')) {
        state.q = '';
        pick({ k: 's:' + result.skill.name });
      }
      if (result.scan.warnings.length) {
        const text = result.scan.warnings.map(function (w) { return w.file + ':' + w.line + ' [' + w.rule + '] ' + w.detail; }).join('\n');
        ui.dialog({ kind: 'hlText', title: t('skillWarnings'), args: { text: text } });
      }
    };
    let result;
    try {
      result = await send(false);
    } catch (error) {
      if (error.status !== 409) throw error;
      ui.dialog({ title: t('skillOverwrite'), text: ui.escapeHtml(error.message), ok: t('overwriteOk'), danger: false,
        on: function () { return send(true).then(finish); } });
      return;
    }
    finish(result);
  }

  const actions = {
    hlSkillPagePick: pick,
    hlSkillRowToggle(d) {
      const s = (state.data?.skills || []).find(function (x) { return x.name === d.k.slice(2); });
      if (!s) return;
      return ui.request('POST', '/api/skills/' + encodeURIComponent(s.name) + '/' + (s.enabled ? 'disable' : 'enable')).catch(ui.fail);
    },
    hlSkillPickFile() {
      const form = ui.dialogState();
      const field = ui.dialogField('hl-skill-upload');
      if (!form || !field) return;
      return ui.pickFileSources({ title: t('skillPickTitle'), accept: '.md,.tgz,.tar.gz,.zip', multiple: false }).then(function (sources) {
        if (ui.dialogState() !== form || !sources.length) return;
        const picked = sources[0];
        if (!picked || (!picked.url && !picked.file)) return;
        ui.syncDialog();
        field.source = picked;
        field.buttonLabel = t('skillChangeFile');
        field.foot = picked.path || picked.file.name || picked.url;
        form.error = '';
        ui.render();
      }, ui.fail);
    },
    hlSkillInstall() {
      const panes = { cur: 'upload', items: [
        { v: 'upload', label: t('skillFile') },
        { v: 'url', label: t('skillLink') },
        { v: 'directory', label: t('skillDirectory') }
      ] };
      const fileField = {
        id: 'hl-skill-upload', pane: 'upload', label: t('skillFile'), buttonLabel: t('skillPickFile'),
        control: { type: 'button', label: '@buttonLabel', act: ui.key('hlSkillPickFile') },
        foot: t('skillFileHint')
      };
      ui.dialog({ title: t('skillInstall'), ok: t('skillInstallOk'), panes: panes, fields: [
        fileField,
        { id: 'hl-skill-url', pane: 'url', label: t('fldUrl'), placeholder: 'https://…', mono: true },
        { id: 'hl-skill-directory', pane: 'directory', label: t('skillDirectory'), placeholder: '/path/to/skill', mono: true }
      ], on: function () {
        if (panes.cur === 'upload') {
          const picked = fileField.source;
          if (!picked) throw new Error(t('skillNeedFile'));
          if (picked.url) return installSkill({ kind: 'url', url: picked.url });
          if (picked.file) return hlSkillUploadSource(picked.file).then(installSkill);
          throw new Error(t('skillNeedFile'));
        }
        const value = ui.val('hl-skill-' + panes.cur);
        if (!value) throw new Error(t(panes.cur === 'url' ? 'skillNeedLink' : 'skillNeedDirectory'));
        return installSkill(panes.cur === 'url' ? { kind: 'url', url: value } : { kind: 'directory', path: value });
      } });
    }
  };
  const inputs = {
    hlSkillQ(e) { state.q = e.target.value; ui.render(); }
  };

  const sourceEvents = source.events || {};
  function changed(d) {
    d = d || {};
    sourceEvents['skills.changed']?.(d);
    if (ui.shown?.('skills')) readSkills().catch(ui.fail);
    const id = ui.topic()?.id;
    if (id && (!d.topicId || ui.topicPath(id).some(function (topic) { return topic.id === d.topicId; }))) {
      if (d.kind !== 'overridden' || id !== d.topicId) ui.refreshTopicAbout(id);
    }
  }
  return {
    models: Object.assign({}, source.models, { page: page }),
    actions: Object.assign({}, source.actions, actions),
    inputs: inputs,
    events: Object.assign({}, sourceEvents, { 'skills.changed': changed }),
    update() {
      source.update?.();
      const shown = ui.shown?.('skills');
      if (shown && (!state.visible || !state.data)) readSkills().catch(ui.fail);
      state.visible = shown;
    },
    select(id, context) {
      if (id !== 'skills' || !context?.item) return;
      const name = context.item, key = 's:' + name;
      const choose = function () {
        if (context.live && !context.live()) return;
        const target = items().find(function (row) { return row.key === key || row.name === name; });
        if (target) pick({ k: target.key, after: context.after });
        else ui.toast(ui.tc('hl.boot.linkCannotOpen'));
      };
      if (state.data) choose();
      else readSkills().then(choose, ui.fail);
    }
  };
}

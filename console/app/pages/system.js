/* The about and system pages, and where the data directories are. */
'use strict';
VM.hlHostAbout = function () {
  const info = HLP.hostAbout;
  return { version: info ? [info.version, info.commit].filter(Boolean).join(' · ') : tc(info === null ? 'hl.about.unavailable' : 'common.loading') };
};
function hlJoinChildPath(base, name) {
  if (!base) return '';
  const sep = base.indexOf('\\') >= 0 && base.indexOf('/') < 0 ? '\\' : '/';
  return base.replace(/[\\/]+$/, '') + sep + name;
}
function hlSamePath(a, b) {
  if (!a || !b) return false;
  return a.replace(/[\\/]+$/, '') === b.replace(/[\\/]+$/, '');
}
/* 系统配置: the settings that take effect at once, and the ones that need a restart. */
VM.hlSystem = function () {
  const storage = HLP.storage;
  const locations = HLP.hostPaths;
  const configured = (locations && locations.configured) || {};
  const activeHome = storage ? ((locations && locations.home) || storage.paths.home) : '';
  const activeTopics = storage ? ((locations && locations.topics) || storage.paths.topics) : '';
  const configuredHome = configured.home || activeHome;
  const configuredTopics = configured.topics || activeTopics;
  const homePending = !!(configuredHome && activeHome && !hlSamePath(configuredHome, activeHome));
  const topicsPending = !!(configuredTopics && activeTopics && !hlSamePath(configuredTopics, activeTopics));
  const topicsFollowsHome = homePending && !topicsPending && !configured.topicsLocked && hlSamePath(activeTopics, hlJoinChildPath(activeHome, 'topics'));
  const displayTopics = topicsFollowsHome ? hlJoinChildPath(configuredHome, 'topics') : configuredTopics;
  const dirRow = function (target, label, help, envName, path) {
    if (!storage) return null;
    const locked = target === 'home' ? configured.homeLocked : configured.topicsLocked;
    const disabled = !!locked || !!HLP.dirPickBusy;
    const pickLabel = tc('hl.system.pickDir', label);
    const pickTip = locked ? tc('hl.system.pickDirLocked', envName) : pickLabel;
    return { dir: true, target: target, label: label, help: help, path: path, pickLabel: pickLabel, pickTip: pickTip, disabled: disabled, busy: HLP.dirPickBusy === target };
  };
  const directoryRows = storage ? [
    dirRow('home', tc('hl.system.home'), tc('hl.system.homeHelp'), 'HOSTLET_HOME', configuredHome),
    dirRow('topics', tc('hl.system.topicsDir'), tc('hl.system.topicsHelp'), 'HOSTLET_TOPICS_DIR', displayTopics)
  ].filter(Boolean) : [];
  const storageMigration = storage && (homePending || topicsPending) ? {
    text: tc('hl.system.dirMigrationNotice'),
    busy: !!HLP.dirPickBusy,
    undoBusy: HLP.dirPickBusy === 'cancel'
  } : null;
  const pluginGroup = function (group) {
    const id = group.scope.replace(/^plugin:/, ''), plugin = (HLP.plugins || []).find(function (one) { return one.name === id; }) || {};
    return Object.assign({}, group, { id: id, title: group.title || plugin.title || id, description: group.description || plugin.description || '',
      state: plugin.error || '', open: navArg('p') === id });
  };
  const pluginGroups = (HLP.config?.groups || []).filter(function (group) {
    if (!group.scope.startsWith('plugin:')) return false;
    const id = group.scope.slice('plugin:'.length);
    return !PLUG_INDEX.get(id)?.configAddress;
  }).map(function (group) { return hlRegistrationGroup(group, 'runtime'); }).filter(Boolean);
  const target = navArg('p');
  if (target) setTimeout(function () {
    if (S.route !== 'system' || navArg('p') !== target) return;
    const group = hlConfigGroup('plugin:' + target);
    if (!hlRegistrationGroup(group, 'runtime') && hlRegistrationGroup(group, 'manifest')) return hlOpen('plugins/' + encodeURIComponent(target));
    const node = Array.from(document.querySelectorAll('[data-config-scope]')).find(function (el) { return el.dataset.configScope === group?.scope; });
    node?.scrollIntoView?.({ block: 'start', behavior: 'smooth' });
  }, 0);
  return {
    lang: S.lang || 'zh',
    langOptions: [['zh', tc('hl.system.langZh')], ['en', tc('hl.system.langEn')]],
    hostedConfigGroups: pluginGroups.map(pluginGroup),
    storageRows: directoryRows,
    storageMigration: storageMigration,
    storageBehavior: storage ? tc('hl.system.storageBehavior', storage.retention.orphanTempHours, storage.retention.logRotateBytes / 1048576) : '',
    env: HLP.config ? Object.keys(HLP.config.env).map(function (k) { return { key: k, title: k, value: HLP.config.env[k] }; }) : []
  };
};
A.hlLangSet = function (d) {
  const next = d && d.v === 'en' ? 'en' : 'zh';
  hlApplyLang(next);
  render(true);
  return hlFetch('PUT', '/api/config', { scope: 'settings', updates: { 'host.lang': next } }).then(function () { return hlReload('system'); }, hlFail);
};
CHANGES.hlLangPick = function (e) { A.hlLangSet({ v: e.target.value }); };
A.hlDirectoryPick = function (d) {
  const target = d && d.target;
  if (!target || !HLP.storage || HLP.dirPickBusy) return;
  const label = target === 'topics' ? tc('hl.system.topicsDir') : tc('hl.system.home');
  const current = (HLP.hostPaths && HLP.hostPaths.configured && HLP.hostPaths.configured[target]) || HLP.storage.paths[target] || '';
  const save = function (picked) {
    if (!picked || picked === current) return;
    return hlFetch('PUT', '/api/host/paths', { target: target, path: picked }).then(function (updated) {
      const targetPending = updated && updated.configured && updated[target]
        ? !hlSamePath(updated.configured[target], updated[target])
        : !!(updated && updated.restartRequired);
      toast(tc(targetPending ? 'hl.system.dirSavedRestart' : 'hl.system.dirMoveCancelled', label));
      return hlReload('system');
    });
  };
  const title = tc('hl.system.pickDir', label);
  if (!webLocalConsole()) return hlDirPick(title, save);
  HLP.dirPickBusy = target;
  render(true);
  return hlFetch('POST', '/api/console/directory/pick', { title: title, initial: current }).then(function (res) {
    return save(res && res.path);
  }).catch(hlFail).finally(function () {
    HLP.dirPickBusy = '';
    render(true);
  });
};
A.hlDirectoryCancel = function (d) {
  if (!HLP.storage || HLP.dirPickBusy) return;
  const locations = HLP.hostPaths;
  const configured = (locations && locations.configured) || {};
  const targets = d && d.target ? [d.target] : ['home', 'topics'].filter(function (target) {
    const active = (locations && locations[target]) || HLP.storage.paths[target];
    const next = configured[target] || active;
    return !!(next && active && !hlSamePath(next, active));
  });
  if (!targets.length) return;
  HLP.dirPickBusy = 'cancel';
  render(true);
  return targets.reduce(function (chain, target) {
    const active = (locations && locations[target]) || HLP.storage.paths[target];
    if (!active) return chain;
    return chain.then(function () { return hlFetch('PUT', '/api/host/paths', { target: target, path: active }); });
  }, Promise.resolve()).then(function () {
    toast(targets.length === 1
      ? tc('hl.system.dirMoveCancelled', targets[0] === 'topics' ? tc('hl.system.topicsDir') : tc('hl.system.home'))
      : tc('hl.system.dirMovesCancelled'));
    return hlReload('system');
  }).catch(hlFail).finally(function () {
    HLP.dirPickBusy = '';
    render(true);
  });
};

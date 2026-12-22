/* The about and system pages, and where the data directories are. */
'use strict';
VM.hlHostAbout = function () {
  const info = HLP.hostAbout;
  return { version: info ? [info.version, info.commit].filter(Boolean).join(' · ') : tc(info === null ? 'hl.about.unavailable' : 'common.loading') };
};
/* 系统配置: the settings that take effect at once, and the ones that need a restart. */
VM.hlSystem = function () {
  const storage = HLP.storage;
  const dirRow = function (target, label, help, envName) {
    if (!storage) return null;
    const locations = HLP.hostPaths;
    const activePath = (locations && locations[target]) || storage.paths[target];
    const configured = (locations && locations.configured) || {};
    const path = configured[target] || activePath;
    const locked = target === 'home' ? configured.homeLocked : configured.topicsLocked;
    const pending = path && activePath && path !== activePath ? tc('hl.system.restartPending') : '';
    const cancelLabel = tc('hl.system.cancelDirMove', label);
    const disabled = !!locked || HLP.dirPickBusy === target;
    const pickLabel = tc('hl.system.pickDir', label);
    const pickTip = locked ? tc('hl.system.pickDirLocked', envName) : pickLabel;
    return { dir: true, target: target, label: label, help: help, path: path, pending: pending, cancelLabel: cancelLabel, pickLabel: pickLabel, pickTip: pickTip, disabled: disabled, busy: HLP.dirPickBusy === target };
  };
  const directoryRows = storage ? [
    dirRow('home', tc('hl.system.home'), tc('hl.system.homeHelp'), 'HOSTLET_HOME'),
    dirRow('topics', tc('hl.system.topicsDir'), tc('hl.system.topicsHelp'), 'HOSTLET_TOPICS_DIR')
  ].filter(Boolean) : [];
  const pluginGroup = function (group) {
    const id = group.scope.replace(/^plugin:/, ''), plugin = (HLP.plugins || []).find(function (one) { return one.name === id; }) || {};
    return Object.assign({}, group, { id: id, title: group.title || plugin.title || id, description: group.description || plugin.description || '',
      state: plugin.error || '', open: navArg('p') === id });
  };
  const pluginGroups = (HLP.config?.groups || []).filter(function (group) { return group.scope.startsWith('plugin:'); })
    .map(function (group) { return hlRegistrationGroup(group, 'runtime'); }).filter(Boolean);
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
      toast(tc(updated && updated.restartRequired ? 'hl.system.dirSavedRestart' : 'hl.system.dirMoveCancelled', label));
      return hlReload('system');
    });
  };
  const title = tc('hl.system.pickDir', label);
  if (!webLocalConsole()) return hlDirPick(title, save);
  HLP.dirPickBusy = target;
  render(true);
  return hlFetch('POST', '/api/console/directory/pick', { title: title, initial: current }).then(function (res) {
    return save(res && res.path);
  }, hlFail).finally(function () {
    HLP.dirPickBusy = '';
    render(true);
  });
};
A.hlDirectoryCancel = function (d) {
  const target = d && d.target;
  if (!target || !HLP.storage || HLP.dirPickBusy) return;
  const label = target === 'topics' ? tc('hl.system.topicsDir') : tc('hl.system.home');
  const active = (HLP.hostPaths && HLP.hostPaths[target]) || HLP.storage.paths[target];
  if (!active) return;
  HLP.dirPickBusy = target;
  render(true);
  return hlFetch('PUT', '/api/host/paths', { target: target, path: active }).then(function () {
    toast(tc('hl.system.dirMoveCancelled', label));
    return hlReload('system');
  }, hlFail).finally(function () {
    HLP.dirPickBusy = '';
    render(true);
  });
};

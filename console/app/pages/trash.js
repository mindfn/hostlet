/* The trash page. */
'use strict';
PAGES.trash = function () { return pdlView('page.trash'); };
VM.hlTrash = function () {
  const days = hlTrashDays(), now = Date.now();
  const q = labelSearchValue('trash', { defaultScope: false }).q.trim().toLowerCase();
  const items = HL.trash.filter(function (item) {
    if (!q) return item.id === item.batchRoot;
    return item.title.toLowerCase().includes(q) || item.originalPath.toLowerCase().includes(q);
  });
  const rows = items.map(function (item) {
    const remaining = item.expiresAt === null ? '' : Math.ceil((item.expiresAt - now) / 86_400_000);
    const retention = remaining === '' ? tc('hl.trash.manualClean') : remaining > 0 ? tc('hl.trash.daysLeft', remaining) : tc('hl.trash.expiringSoon');
    const detail = [item.originalPath, item.underCount ? tc('hl.trash.underCount', item.underCount) : '',
      tc('hl.trash.deletedAt', hlMsgTime(item.deletedAt)), retention].filter(Boolean).join(' · ');
    return { id: item.id, title: item.title, detail: detail, excerpt: hlLine(item.summary, 160) };
  });
  return {
    rows: rows, empty: HL.trash.length === 0,
    retention: days > 0 ? tc('hl.trash.retentionDays', days) : tc('hl.trash.retentionManual'),
  };
};
function hlTrashItem(id) { return HL.trash.find(function (item) { return item.id === id; }); }
A.hlTrashPreview = function (d) {
  return hlFetch('GET', webApiPath('/api/trash/:id/preview', { id: d.id })).then(function (item) {
    if (S.route !== 'trash') return;
    item.messages.forEach(function (message) { message.byline = message.who + ' · ' + hlMsgTime(message.createdAt); });
    dialog({ kind: 'hlTrashPreview', title: item.title, args: item });
  }, hlFail);
};
A.hlTrashRestore = function (d) {
  return hlFetch('POST', webApiPath('/api/trash/:id/restore', { id: d.id })).then(function (result) {
    toast(result.movedToRoot ? tc('hl.trash.restoredRoot', result.reason) : tc('hl.trash.restored', result.topic.title));
  }, hlFail);
};
A.hlTrashPurge = function (d) {
  const item = hlTrashItem(d.id);
  if (!item) return;
  dialog({ title: tc('hl.trash.purgeTitle', item.title), text: tc('hl.trash.purgeText'),
    ok: tc('hl.trash.purgeOk'), danger: true, on: function () { return hlFetch('DELETE', webApiPath('/api/trash/:id', { id: d.id })); } });
};
A.hlTrashEmpty = function () {
  dialog({ title: tc('hl.trash.emptyTitle'), text: tc('hl.trash.emptyText', HL.trash.length),
    ok: tc('hl.trash.emptyOk'), danger: true, on: function () { return hlFetch('POST', '/api/trash/empty'); } });
};

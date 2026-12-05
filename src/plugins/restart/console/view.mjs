export default function (ui) {
  let status = null, seen = false;
  const waiting = () => status?.waiting || null;
  const detail = () => waiting()?.detail || null;
  const textOf = (value, fallback) => value?.i18n && ui.tText ? ui.tText(value.i18n, fallback) : fallback;
  const local = (value) => value?.labelI18n && ui.tText ? ui.tText(value.labelI18n, value.label) : value?.label;
  const keyOf = (action) => JSON.stringify([action.method, action.path, action.body]);

  ui.request('GET', '/api/host/restart').then(function (current) {
    if (seen) return;
    status = current;
    ui.render();
  }).catch(ui.fail);

  const members = () => ui.vm('hlPluginMembers') || [];
  const ownerId = () => ui.owner()?.id;
  const worksHere = (meta) => function (id) { return !meta?.members?.length || meta.members.includes(id); };
  const deliveryPending = () => {
    const t = ui.topic(), meta = t && ui.topicById(t.id), state = waiting();
    if (!t || !meta || meta.archivedAt != null || !state?.holding || t.liveCount) return false;
    const admitted = worksHere(meta), pool = members();
    return (t.unread || []).some(function (item) {
      if (item.from?.kind !== 'member' || item.from.id !== ownerId()) return false;
      const recipient = pool.find(function (m) { return m.id === item.memberId; });
      return recipient?.canReceive === true && admitted(recipient.id);
    });
  };
  const confirmText = (text) => ({
    parts: String(text || '').split('\n').flatMap(function (line, index) {
      return index ? [{ br: true }, { lit: line }] : [{ lit: line }];
    }),
  });

  return {
    models: {
      composer() {
        return detail() ? { waiting: true } : null;
      },
      delivery() {
        return deliveryPending() ? { show: true } : null;
      },
      waiting() {
        const current = detail();
        if (!current) return null;
        return {
          text: textOf(current, current.text),
          actions: (current.actions || []).map(function (action) {
            return { key: keyOf(action), label: local(action), danger: !!action.danger };
          }),
        };
      },
    },
    actions: {
      act(d) {
        const getAction = function () { return detail()?.actions?.find(function (action) { return keyOf(action) === d.key; }); };
        const action = getAction();
        if (!action) return;
        const run = function () {
          return ui.request(action.method, action.path, action.body).then(function (result) {
            if (typeof result?.feedback === 'string') ui.toast(result.feedback);
          }).catch(ui.fail);
        };
        if (!action.confirm) return run();
        const confirm = action.confirm;
        const title = confirm.titleI18n && ui.tText ? ui.tText(confirm.titleI18n, confirm.title) : confirm.title;
        const text = confirm.textI18n && ui.tText ? ui.tText(confirm.textI18n, confirm.text) : confirm.text;
        const ok = confirm.okI18n && ui.tText ? ui.tText(confirm.okI18n, confirm.ok || action.label) : (confirm.ok || local(action));
        ui.dialog({
          title, text: confirmText(text), ok, danger: action.danger,
          on() {
            if (JSON.stringify(getAction()) !== JSON.stringify(action)) return ui.toast(ui.t('noticeUpdated'));
            return run();
          },
        });
      },
    },
    events: {
      'restart.changed'(current) {
        seen = true;
        status = current;
        if (!current?.waiting?.detail) ui.closePop('restart.waiting');
        ui.render();
      },
    },
  };
}

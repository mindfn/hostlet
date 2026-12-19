export default function (ui) {
  let shown = false, status, error = '', request = 0;
  const recoveryList = ui.collection('recovery', {
    key: () => 'status',
    read() {
      const reading = ++request;
      return ui.request('GET', '/api/recovery').then(
        (result) => [result],
        (failure) => {
          if (reading === request && !ui.signal.aborted) {
            error = failure.message;
            if (shown) ui.render();
          }
          throw failure;
        },
      );
    },
    changed(items) {
      status = items[0] ?? null;
      error = '';
      if (shown) ui.render();
    },
  });
  function read() {
    return recoveryList.read();
  }
  return {
    update() {
      const active = ui.vm('plugin:ops/dashboard')?.tab === 'performance';
      if (active === shown) return;
      shown = active;
      if (active) read();
    },
    actions: { reload: read },
    models: {
      status() {
        if (!status || error) return { error, loading: !error };
        const time = at => at == null ? '—' : new Date(at).toLocaleString(ui.lang());
        const waiting = Array.isArray(status.items) ? status.items : [];
        return {
          status: [
            { k: ui.t('network'), v: ui.t(status.outage ? 'outage' : 'ready'), tone: status.outage ? 'warn' : '' },
            { k: ui.t('pending'), v: String(waiting.length) },
            { k: ui.t('last'), v: time(status.lastProbeAt) },
            { k: ui.t('next'), v: time(status.nextProbeAt) },
          ],
          hasItems: waiting.length > 0,
          items: waiting.map(item => ({
            id: item.replyId, topic: ui.topicById(item.topicId)?.title ?? item.topicId,
            sub: [ui.member(item.memberId)?.name ?? item.memberId, time(item.failedAt), item.reason].filter(Boolean).join(' · '),
            address: 'chat-' + item.topicId + '/' + item.replyId,
          })),
        };
      },
    },
  };
}

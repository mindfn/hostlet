export default function (ui) {
  let shown = false, status, error = '', request = 0;
  function read() {
    const reading = ++request;
    void ui.request('GET', '/api/recovery').then(result => {
      if (reading !== request) return;
      status = result;
      error = '';
      ui.render();
    }, failure => {
      if (reading !== request || ui.signal.aborted) return;
      error = failure.message;
      ui.render();
    });
  }
  return {
    update() {
      const active = ui.vm('plugin:ops/dashboard')?.tab === 'performance';
      if (active === shown) return;
      shown = active;
      if (active) read();
    },
    events: { 'recovery.changed'() { if (shown) read(); } },
    actions: { reload: read },
    models: {
      status() {
        if (!status || error) return { error, loading: !error };
        const time = at => at == null ? '—' : new Date(at).toLocaleString(ui.lang());
        const cooldowns = Array.isArray(status.cooldowns) ? status.cooldowns : [];
        const waiting = [...(Array.isArray(status.items) ? status.items : []), ...cooldowns];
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
            sub: [ui.member(item.memberId)?.name ?? item.memberId, time(item.failedAt), item.reason,
              ...(item.retryAt ? [ui.t('retryAt', time(item.retryAt))] : [])].filter(Boolean).join(' · '),
            address: 'chat-' + item.topicId + '/' + item.replyId,
          })),
        };
      },
    },
  };
}

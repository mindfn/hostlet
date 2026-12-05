/* Browser preference lives in the console plugin: refresh discovered candidates and render its declared config group. */
export default function (ui) {
  let loaded = false, loading = false;
  const local = () => ui.isLocalConsole();
  function ensureLoaded() {
    if (loaded || loading || !local()) return;
    loading = true;
    ui.request('POST', '/api/console/browser/options').then(() => {
      loaded = true;
      return ui.config.refresh();
    }, () => {}).finally(() => { loading = false; });
  }
  return {
    conditions: { local },
    models: {
      browserSetting() {
        if (!local()) return { form: null };
        ensureLoaded();
        const group = ui.config.group('plugin:console');
        const browser = group?.fields.find((field) => field.key === 'browser');
        return { form: browser?.managedCall ? ui.config.model({ scope: group.scope, stateKey: group.scope + ':browser',
          fields: [{ ...browser, hidden: false }] }) : null };
      },
    },
  };
}

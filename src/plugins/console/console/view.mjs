/* Browser preference lives in the console plugin: refresh discovered candidates and render its declared config group. */
export default function (ui) {
  let loaded = false, loading = false;
  function ensureLoaded() {
    if (loaded || loading) return;
    loading = true;
    ui.request('POST', '/api/console/browser/options').then(() => {
      loaded = true;
      return ui.config.refresh();
    }, () => {}).finally(() => { loading = false; });
  }
  return {
    models: {
      browserSetting() {
        ensureLoaded();
        const group = ui.config.group('plugin:console');
        const browser = group?.fields.find((field) => field.key === 'browser');
        return { form: browser?.managedCall ? ui.config.model({ scope: group.scope, stateKey: group.scope + ':browser',
          fields: [{ ...browser, hidden: false }] }) : null };
      },
    },
  };
}

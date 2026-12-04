/* Browser preference lives in the console plugin: refresh discovered candidates and render its declared config group. */
export default function (ui) {
  let loaded = false, loading = false;
  const local = () => typeof webLocalConsole === 'function' && webLocalConsole();
  function ensureLoaded() {
    if (loaded || loading || !local()) return;
    loading = true;
    ui.request('POST', '/api/console/browser/options').then(() => {
      loaded = true;
      return typeof hlConfigRefresh === 'function' ? hlConfigRefresh() : null;
    }, () => {}).finally(() => { loading = false; });
  }
  return {
    conditions: { local },
    models: {
      browserSetting() {
        if (!local()) return { form: null };
        ensureLoaded();
        const group = typeof hlConfigGroup === 'function' ? hlConfigGroup('plugin:console') : null;
        const browser = group?.fields.find((field) => field.key === 'browser');
        return { form: browser?.managedCall ? cfModel({ scope: group.scope, stateKey: group.scope + ':browser',
          fields: [{ ...browser, hidden: false }] }) : null };
      },
    },
  };
}

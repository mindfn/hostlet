/* Appearance on this device: theme, palette, the window's background. */
'use strict';
/* 外观: appearance on this device, all of it through what the engine already keeps (the theme in use, light or dark, the background, sizes).
   The built-in theme colors share the layout and assets. Editing a preset creates a custom theme in this browser. */
function hlPalette(id) { return BUILTIN_PALETTES.find(function (b) { return b.id === id; }) || {}; }
VM.hlTheme = function () {
  const mode = S.tweaks.theme || 'system', t = pdlThemes(), st = S.style, pal = S.pdlPalette;
  const row = function (x, custom) {
    return { id: x.id, name: pdlRoName(x), editKey: custom ? 'theme:' + x.id : '', sub: custom ? tc('hl.theme.customSub', pdlText(hlPalette(x.palette).name)) : tc('hl.theme.sysSub'), custom: custom, pack: false, active: t.active === x.id,
      accent: ((((x.full || {}).tokens || {})[x.palette] || {}).light || {}).accent || hlPalette(x.palette).accent || '' };
  };
  const palettes = PDL_SYS_THEMES.map(function (x) { return row(x, false); });
  const packs = pdlThemePacks().map(function (p) {
    return { id: p.id, packId: p.theme, name: p.name, editKey: '', sub: tc('hl.theme.packSub', p.src || '1'), custom: false, pack: !p.builtin, active: t.active === p.id, accent: '' };
  });
  const customs = t.customs.map(function (c) { return row(c, true); });
  const themeGroups = [{ key: 'palettes', items: palettes }];
  if (packs.length) themeGroups.push({ key: 'packs', title: tc('hl.theme.themePacks'), items: packs });
  themeGroups.push({ key: 'customs', title: tc('hl.theme.customThemes'), items: customs });
  return { modes: ['system', 'light', 'dark'].map(function (v) { return { v: v, active: mode === v, thumb: (v === 'dark' ? [] : [{ palette: pal, mode: 'light' }]).concat(v === 'light' ? [] : [{ palette: pal, mode: 'dark' }]) }; }),
    themes: palettes.concat(packs, customs), themeGroups: themeGroups,
    style: Object.assign({}, st, { motion: st.motion || 'system' }), density: S.tweaks.compact ? 'compact' : 'comfort' };
};
A.hlThemeMode = function (d) { S.tweaks.theme = d.v; store.set('tweaks', S.tweaks); themeSync(); render(true); };
A.themeFlip = function () { const dark = S.tweaks.theme === 'dark' || (S.tweaks.theme === 'system' && matchMedia('(prefers-color-scheme: dark)').matches); A.hlThemeMode({ v: dark ? 'light' : 'dark' }); };
A.hlThemeStyle = function (d) { const p = {}; p[d.k] = d.v; styleSet(p); };
CHANGES.stylePick = function (e) { const p = {}; p[e.target.dataset.k] = e.target.value; styleSet(p); };
CHANGES.densityPick = function (e) { S.tweaks.compact = e.target.value === 'compact'; store.set('tweaks', S.tweaks); render(true); };
matchMedia('(prefers-reduced-motion: reduce)').addEventListener('change', function () { applyStyle(); });
/* Back to how the theme came: sizes, motion and corners are part of the theme in use. It can be taken back. */
RESETS.style = {
  get: function () { return (S.pdlDoc && S.pdlDoc.full.style) || {}; },
  set: function (v) { if (JSON.stringify(v) === JSON.stringify(RESETS.style.get())) return; pdlDocEdit(function (full) { full.style = v; }); applyStyle(); },
  def: function () { return {}; }, text: function () { return tc('hl.theme.styleReset'); }
};
/* Export & import: custom themes export as .hostlet-theme.json; installed packs export as .zip; import accepts both .json and .zip. */
A.hlThemeExport = function (d) { return A.pdlThemeExport(d); };
A.hlThemeImport = function () {
  PLATFORM.pickFile('.json,.zip,application/json,application/zip', function (file) {
    if (/\.zip$/i.test(file.name)) {
      THEME_PACKS.install(file).then(function (r) {
        if (r.custom) {
          const why = pdlThemePackWhy(r.custom);
          if (why) { toast(why); return; }
          const c = pdlThemeAdd(r.custom); toast(tc('hl.theme.imported', c.name)); render(true);
          return;
        }
        return THEME_PACKS.list().then(function (list) {
          pdlPacksRefresh(list, r.id);
          toast(tc('hl.theme.packInstalled', (r.pack && r.pack.name) || r.id));
        });
      }).catch(function (err) { toast((err && err.message) || tc('hl.theme.notThemeFile')); });
      return;
    }
    file.text().then(function (text) {
      let pack = null; try { pack = JSON.parse(text); } catch (e) { /* said below */ }
      const why = pack ? pdlThemePackWhy(pack) : tc('hl.theme.notThemeFile');
      if (why) { toast(why); return; }
      const c = pdlThemeAdd(pack); toast(tc('hl.theme.imported', c.name)); render(true);
    });
  });
};
/* The window's background: none, the one the theme brings, or a picture of one's own. One's own pictures are kept in
   this browser (the platform's asset store), not on the host: how the console looks is this device's. Only the one in
   use is read when the page starts. */
const BG_LIMIT = 20, BG_FILE_LIMIT = 20 * 1024 * 1024;
const BG_SAID_KEYS = { unsupportedImage: 'hl.theme.bgUnsupported', limit: 'hl.theme.bgLimit', tooLarge: 'hl.theme.bgTooLarge', saveFailed: 'hl.theme.bgSaveFail', readFailed: 'hl.theme.bgReadFail' };
S.bgError = '';
VM.themeBg = function () {
  const b = S.bg;
  return { home: b.home || 'none', homeTr: 100 - b.homeTr, on: !!b.home && b.home !== 'none', full: b.images.length >= BG_LIMIT, feedback: BG_SAID_KEYS[S.bgError] ? tc(BG_SAID_KEYS[S.bgError], BG_LIMIT) : S.bgError,
    options: [{ v: 'none', label: tc('hl.theme.bgNone') }, { v: PDL_LAYOUT.background.image, label: tc('hl.theme.bgBuiltin') }].concat(b.images.map(function (x) { return { v: x.id, label: FORMATS.stem(x.name), remove: { act: 'bgRemove', args: { id: x.id }, label: tc('hl.common.delete') } }; })) };
};
function bgShown() { renderForget(); render(true); }   /* the pages kept under the one in front were drawn with the old background */
function bgRead(id) {
  if (!S.bg.images.some(function (x) { return x.id === id; }) || ASSET_LAYERS.user[id]) return Promise.resolve();
  return PLATFORM.assets.get(id).then(function (a) { if (!a) throw new Error(); ASSET_LAYERS.user[id] = a; }).catch(function () { S.bgError = 'readFailed'; });
}
onStart('late', function () { return bgRead(S.bg.home); });
CHANGES.bgPick = function (e) { S.bgError = ''; bgSet({ home: e.target.value }); bgRead(e.target.value).then(bgShown); };
/* The veil follows the handle while it is dragged; what it is left at is kept. */
INPUTS.bgOp = function (e) { BG_LIVE = { homeTr: 100 - +e.target.value }; liveVar('--veil-g', bgState().g + '%'); ctGridSync(); };
document.addEventListener('change', function (e) { if (!BG_LIVE || e.target.dataset.input !== 'bgOp') return; const p = BG_LIVE; BG_LIVE = null; bgSet(p); bgShown(); });
function bgReadImage(file) {
  return new Promise(function (resolve, reject) {
    const src = URL.createObjectURL(file), image = new Image();
    image.onload = function () { resolve({ type: 'image', mime: file.type, name: file.name, src: src }); };
    image.onerror = function () { URL.revokeObjectURL(src); reject(new Error('unsupportedImage')); };
    image.src = src;
  });
}
async function bgAdd(files) {
  S.bgError = S.bg.images.length + files.length > BG_LIMIT ? 'limit' : files.some(function (f) { return f.size > BG_FILE_LIMIT; }) ? 'tooLarge' : '';
  if (S.bgError) { render(true); return; }
  try {
    const images = await Promise.all(files.map(bgReadImage)), added = [];
    for (const image of images) {
      const id = 'user.' + PLATFORM.uuid();
      ASSET_LAYERS.user[id] = await PLATFORM.assets.put(id, image); URL.revokeObjectURL(image.src);
      added.push({ id: id, name: image.name });
    }
    bgSet({ home: added[0].id, images: S.bg.images.concat(added) });
  } catch (error) { S.bgError = BG_SAID_KEYS[error.message] ? error.message : 'saveFailed'; }
  bgShown();
}
A.bgUpload = function () { PLATFORM.pickFiles('image/*', bgAdd); };
A.bgRemove = async function (d) {
  S.bgError = '';
  try { await PLATFORM.assets.remove(d.id); delete ASSET_LAYERS.user[d.id]; const b = S.bg; bgSet({ home: b.home === d.id ? 'none' : b.home, images: b.images.filter(function (x) { return x.id !== d.id; }) }); }
  catch (error) { S.bgError = 'saveFailed'; }
  bgShown();
};
A.hlInstanceStop = function (d) {
  const scope = d.all ? {} : { topicId: d.topic, memberId: d.member };
  hlFetch('POST', '/api/instances/stop', { scope: scope, force: false }).then(function (busy) {
    hlReload('instances').catch(hlFail);
    if (busy.length) dialog({ title: tc('hl.members.busyStopTitle', busy.length), text: tc('hl.members.busyStopText'), ok: tc('hl.members.busyStopOk'), on: function () {
      return hlFetch('POST', '/api/instances/stop', { scope: scope, force: true });
    } });
  }, hlFail);
};
A.hlPluginToggle = function (d, el) {
  const p = HLP.plugins.find(function (x) { return x.name === d.name; });
  if (!p || p.core || p.foundation) return;
  const off = !p.enabled;
  const send = function (confirm, plan) {
    const body = { action: off ? 'enable' : 'disable' };
    if (confirm) body.confirm = true;
    if (plan) body.plan = plan;
    return hlFetch('POST', webApiPath('/api/plugins/:name/switch', { name: p.name }), body);
  };
  const restore = function () { if (el) el.setAttribute('aria-checked', off ? 'false' : 'true'); };
  const askSwitch = function (error) {
    const plan = error.data && error.data.plan;
    dialog({
      title: tc(off ? 'hl.ext.enablePluginTitle' : 'hl.ext.disablePluginTitle', p.title || p.name),
      text: h(error.message),
      ok: tc('hl.common.continue'),
      danger: false,
      on: function () {
        return send(true, plan).catch(function (err) {
          restore();
          if (err.status === 409) {
            askSwitch(err);
            return;
          }
          throw err;
        });
      },
    });
  };
  const run = function () {
    return send(false).catch(function (error) {
      restore();
      if (error.status !== 409) throw error;
      askSwitch(error);
    });
  };
  /* The switch flips itself when pressed; while the question is open nothing has changed yet, so it is put back until the answer is yes. */
  if (!off && p.caution) {
    restore();
    dialog({ title: tc('hl.ext.disablePluginTitle', p.title || p.name), text: p.caution, ok: tc('hl.common.close'), on: function () { return run(); } });
  } else {
    run().catch(hlFail);
  }
};


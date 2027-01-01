export default function (ui) {
  const models = {}, actions = {}, unbind = [];
  let stylesheet;
  /* The visible terminal pane owns its connection. The terminal plugin owns the shell. */
  let hlTerminal;

  /* A dialog showing an operation's `terminal` result (this plugin's pdl `results`): the host session it names. */
  function dialogTerminal() {
    const shown = ui.dialogState()?.result;
    return shown?.kind === 'terminal' && typeof shown.data?.path === 'string' && shown.data.path.startsWith('/api/terminals/') ? shown : null;
  }
  function hlTerminalShown() {
    const cmd = dialogTerminal();
    if (cmd) return cmd.data.path;
    const tid = ui.topic()?.id;
    if (tid && ui.shown('terminal') && ui.viewVisible('terminal', ui.effectiveMain() === 'terminal' ? 'main' : 'panel', tid)) {
      return ui.apiPath('/api/topics/:id/terminal', { id: tid });
    }
  }

  models.hlTerminal = function () {
    const t = hlTerminal?.path === hlTerminalShown() ? hlTerminal : null;
    const state = t?.state || 'checking';
    const message = state === 'connected' ? ui.tc('wsTerminal.connected')
      : state === 'empty' ? ui.tc('wsTerminal.disconnected')
      : t?.message || ui.tc('wsTerminal.' + state);
    return {
      message: message, screen: t?.screen,
      tone: state === 'connected' ? 'ok' : null,
      canOpen: !dialogTerminal() && (state === 'empty' || state === 'ended'), canAttach: state === 'disconnected', canClose: state === 'connected',
    };
  };

  const TERMINAL_OPS = new Set(['open', 'stream', 'input', 'resize', 'close']);
  async function hlTerminalRequest(t, op, body = {}) {
    if (!TERMINAL_OPS.has(op)) throw new TypeError('Unsupported terminal op: ' + String(op));
    const response = await fetch(t.path + '/' + op, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: t.controller.signal,
    });
    if (!response.ok) {
      const data = await response.json().catch(function () { return {}; });
      if (response.status === 401 && data.redirect === '/') location.replace('/');
      throw new Error(data.error || response.statusText);
    }
    if (op !== 'stream') await response.text();
    return response;
  }
  function hlTerminalRelease() {
    const prior = hlTerminal;
    hlTerminal = undefined;
    prior?.controller.abort();
    if (prior?.screen) ui.emit('terminal:detach', { id: prior.screen.id });
  }
  function hlTerminalLost(t, error) {
    if (t !== hlTerminal || t.controller.signal.aborted || t.state === 'ended') return;
    t.controller.abort();
    t.state = 'disconnected';
    t.message = error?.message;
    if (t.screen) t.screen.status = 'disconnected';
    ui.drawSoon('hlTerminal');
  }
  function hlTerminalFrame(t, frame) {
    if (frame.type === 'ready') {
      t.screen = { channel: 'terminal', label: dialogTerminal()?.title || ui.tc('wsTerminal.mine'), id: frame.attachment, mine: true, status: 'connected', output: frame.output, focus: t.focus };
      t.state = 'connected';
      ui.render('hlTerminal');   /* Register the screen before consuming any output frames in this chunk. */
    } else if (frame.type === 'output') {
      ui.emit('terminal:output', { id: t.screen.id, data: frame.data });
    } else if (frame.type === 'exit') {
      t.message = t.state === 'closing' ? ui.tc('wsTerminal.ended') : frame.signal ? ui.tc('wsTerminal.signal', frame.signal) : ui.tc('wsTerminal.exitCode', frame.code);
      t.state = t.screen.status = 'ended';
      ui.drawSoon('hlTerminal');
      const command = dialogTerminal();
      if (command?.data.path === t.path) command.onExit?.(frame)?.catch(ui.fail);
    }
  }
  async function hlTerminalRead(t, open) {
    if (open) await hlTerminalRequest(t, 'open');
    const response = await hlTerminalRequest(t, 'stream');
    if (t !== hlTerminal) return;
    if (response.status === 204) {
      t.state = 'empty';
      ui.drawSoon('hlTerminal');
      return;
    }
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let rest = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done || t !== hlTerminal || t.controller.signal.aborted) break;
      rest += value;
      let end;
      while ((end = rest.indexOf('\n')) >= 0 && t === hlTerminal && !t.controller.signal.aborted) {
        const frame = JSON.parse(rest.slice(0, end));
        rest = rest.slice(end + 1);
        hlTerminalFrame(t, frame);
      }
    }
    hlTerminalLost(t);
  }
  function hlTerminalConnect(path, open, focus = false) {
    hlTerminalRelease();
    const t = hlTerminal = { path: path,
      focus: focus, state: open ? 'opening' : 'checking', controller: new AbortController(), pending: Promise.resolve() };
    ui.drawSoon('hlTerminal');
    hlTerminalRead(t, open).catch(function (error) { hlTerminalLost(t, error); });
  }
  function update() {
    const id = hlTerminalShown();
    if (id === hlTerminal?.path) return;
    if (id) hlTerminalConnect(id, false, !!dialogTerminal());
    else hlTerminalRelease();
  }

  actions.hlTerminalOpen = function () {
    const id = hlTerminalShown();
    if (!id) return;
    const t = hlTerminal;
    if (t?.state === 'connected') { ui.emit('terminal:focus', { id: t.screen.id }); return; }
    if (t?.state !== 'opening' && t?.state !== 'closing') hlTerminalConnect(id, true, true);
  };
  actions.hlTerminalAttach = function () {
    const id = hlTerminalShown();
    if (id) hlTerminalConnect(id, false, true);
  };
  actions.hlTerminalClose = function () {
    const t = hlTerminal;
    if (t?.state !== 'connected' || hlTerminalShown() !== t.path) return;
    t.state = t.screen.status = 'closing';
    ui.drawSoon('hlTerminal');
    hlTerminalRequest(t, 'close', { attachment: t.screen.id }).catch(function (error) { hlTerminalLost(t, error); });
  };
  function hlTerminalSend(id, op, commands) {
    const t = hlTerminal;
    if (t?.screen?.id !== id || t.state !== 'connected' || hlTerminalShown() !== t.path) return;
    /* Xterm's input order matters, including Ctrl+C after a command. Nothing queued can follow a detached pane. */
    t.pending = t.pending.then(async function () {
      for (const command of commands) {
        if (hlTerminal !== t || t.state !== 'connected') return;
        await hlTerminalRequest(t, op, Object.assign({ attachment: id }, command));
      }
    }).catch(function (error) { hlTerminalLost(t, error); });
  }
  unbind.push(ui.io('terminal:input', function (e) {
    const chunks = e.data.match(/.{1,16384}/gsu) || [];
    hlTerminalSend(e.id, 'input', chunks.map(function (data) { return { data: data }; }));
  }));
  unbind.push(ui.io('terminal:resize', function (e) { hlTerminalSend(e.id, 'resize', [{ cols: e.cols, rows: e.rows }]); }));
  unbind.push(ui.io('terminal:error', function (e) {
    if (hlTerminal?.screen?.id !== e.id) return;
    hlTerminal.screen = null;
    ui.emit('terminal:detach', { id: e.id });
    hlTerminalLost(hlTerminal, e.error);
  }));

  /* 终端：xterm（第一次用到时加载，连同它自己的样式） */
  let webXterm = null;
  function webXtermLoad() {
    const link = document.createElement('link');
    stylesheet = link;
    link.rel = 'stylesheet'; link.href = '/terminal/lib/css/xterm.css';
    const style = new Promise(function (resolve, reject) {
      link.onload = resolve;
      link.onerror = function () { reject(new Error(ui.tc('wsTerminal.assetsError'))); };
    });
    document.head.appendChild(link);
    const asset = function (path) { return new URL('/terminal/lib/' + path, location.origin).href; };
    return Promise.all([import(asset('xterm/xterm.mjs')), import(asset('fit/addon-fit.mjs')), style]).catch(function (error) {
      link.remove(); webXterm = null; throw error;
    });
  }
  function webTerminal(el, o) {
    webXterm = webXterm || webXtermLoad();
    return webXterm.then(function (m) {
      const term = new m[0].Terminal(o), fit = new m[1].FitAddon(); term.loadAddon(fit); term.open(el);
      term.textarea.id = 'tm-input-' + el.dataset.terminal;   /* let the page restore focus after a redraw */
      return { write: function (d) { term.write(d); }, reset: function () { term.reset(); }, set: function (x) { Object.assign(term.options, x); },
        fit: function () { fit.fit(); return { cols: term.cols, rows: term.rows }; }, focus: function () { term.focus(); },
        onData: function (fn) { term.onData(fn); }, onResize: function (fn) { term.onResize(fn); }, dispose: function () { term.dispose(); } };
    });
  }
  const releaseTerminal = ui.registerTerminal(webTerminal);
  return {
    models, actions, update, select: actions.hlTerminalOpen,
    dispose() {
      hlTerminalRelease();
      unbind.forEach(function (release) { release(); });
      stylesheet?.remove();
      releaseTerminal();
    }
  };
}

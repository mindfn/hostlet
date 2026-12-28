// Run manually with Node 24 and Chrome. No live host, browser profile or CI thresholds.
// node scripts/bench-console.mjs --save before.json
// node scripts/bench-console.mjs --compare before.json --save after.json
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { loadavg, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { parseArgs } from 'node:util';

const { values: { save, compare } } = parseArgs({ options: { save: { type: 'string' }, compare: { type: 'string' } } });
const before = compare && JSON.parse(await readFile(compare, 'utf8'));
const chrome = process.env.CHROME_BIN || ({
  darwin: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  win32: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
})[process.platform] || 'google-chrome';
const root = await mkdtemp(join(tmpdir(), 'hostlet-console-'));
const children = [];
let socket;

function launch(file, args, pattern, env) {
  const child = spawn(file, args, { cwd: new URL('../', import.meta.url), env, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  return new Promise((resolve, reject) => {
    let log = '';
    const fail = () => reject(new Error(file + ' failed to start: ' + log.slice(-1200)));
    const timer = setTimeout(fail, 30000);
    child.once('error', reject);
    child.once('exit', fail);
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => {
      log = (log + chunk).slice(-4096);
      const match = log.match(pattern);
      if (match) { clearTimeout(timer); resolve(match[1]); }
    });
    child.once('close', () => clearTimeout(timer));
  });
}

async function connect(port) {
  const [page] = (await (await fetch('http://127.0.0.1:' + port + '/json/list')).json()).filter(p => p.type === 'page');
  socket = new WebSocket(page.webSocketDebuggerUrl);
  await once(socket, 'open');
  let seq = 0;
  const pending = new Map();
  socket.onmessage = ({ data }) => {
    const { id, result, error } = JSON.parse(data);
    const job = pending.get(id);
    if (!job) return;
    pending.delete(id);
    clearTimeout(job.timer);
    if (error) job.reject(new Error(error.message));
    else job.resolve(result);
  };
  socket.onclose = () => {
    for (const job of pending.values()) { clearTimeout(job.timer); job.reject(new Error('Chrome closed')); }
    pending.clear();
  };
  return (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => reject(new Error('CDP timeout: ' + method)), 20000);
    pending.set(id, { resolve, reject, timer });
    socket.send(JSON.stringify({ id, method, params }));
  });
}

async function seed(url) {
  async function post(path, body) {
    const response = await fetch(url + '/api/topics' + path, { method: 'POST',
      headers: { origin: url, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    if (!response.ok) throw new Error(await response.text());
    return response.json();
  }
  const ids = [];
  for (let i = 0; i < 50; i++) {
    const { id } = await post('', { title: 'Bench ' + i });
    ids.push(id);
    if (i < 45) continue;
    let replyTo;
    for (let j = 0; j < 80; j++) {
      const content = ['## Console ' + i + ' / ' + j, '**Markdown** · [local](#home) · `status`',
        '- Measure the first frame\n- Keep the reading position\n- Revisit a long conversation',
        '> Verify layout stability before and after switching.',
        '| topic | row |\n| --- | --- |\n| ' + i + ' | ' + j + ' |',
        '```js\nconst rows = [1, 2, 3];\nconsole.log(rows.map(n => n * n));\n```'].join('\n\n');
      const { message } = await post('/' + id + '/messages', { content, replyTo, targets: [] });
      replyTo ??= message.id;
    }
  }
  return ids;
}

// These functions run inside the page. Wait for the destination row, not just the new URL.
async function switchTopic(id, anchor) {
  const button = document.querySelector('[data-act="hlTopic"][data-id="' + id + '"]');
  if (!button) throw new Error('Missing topic row ' + id);
  const start = performance.now();
  button.click();
  let stream, row;
  do {
    await new Promise(requestAnimationFrame);
    if (performance.now() - start > 5000) throw new Error('No first frame for ' + id);
    stream = streamRoot();
    row = HL.topic?.id === id && stream && streamMessage(stream, HL.topic.messages.at(-1)?.id);
  } while (!row || !row.getClientRects().length);
  const firstMs = performance.now() - start;
  const offset = () => {
    const target = streamMessage(streamRoot(), anchor?.mid || HL.topic.messages.at(-1).id);
    if (!target?.isConnected) throw new Error('Reading anchor missing in ' + id);
    return target.getBoundingClientRect().top - streamRoot().getBoundingClientRect().top;
  };
  const y = offset();
  await new Promise(r => setTimeout(r, Math.max(0, 500 - (performance.now() - start))));
  const end = offset();
  return { firstMs, travelPx: Math.abs(end - y), ...(anchor && {
    firstErrorPx: Math.abs(y - anchor.off), errorPx: Math.abs(end - anchor.off),
  }) };
}
async function setAnchor() {
  const s = streamRoot();
  const target = HL.topic.messages.at(-2).id;
  streamMessage(s, target).scrollIntoView({ block: 'start', behavior: 'instant' });
  s.scrollTop += 35;
  await new Promise(r => setTimeout(r, 200));
  const at = streamReadingPosition(s);
  if (!at?.mid) throw new Error('Expected a non-bottom reading anchor');
  return { mid: at.mid, off: streamMessage(s, at.mid).getBoundingClientRect().top - s.getBoundingClientRect().top };
}
async function scrollFloor() {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  for (let i = 0; i < 30 && streamRoot().querySelectorAll('[data-stream] > [data-mid]').length < 80; i++) {
    streamRoot().querySelector('[data-act="hlFloorExpandRun"],[data-act="hlFloorEarlier"]')?.click();
    await sleep(100);
  }
  const s = streamRoot();
  if (s.querySelectorAll('[data-stream] > [data-mid]').length < 80) throw new Error('Long floor did not fully expand');
  s.scrollTop = 0;
  await sleep(200);
  const tasks = [], frames = [];
  const observer = new PerformanceObserver(list => tasks.push(...list.getEntries()));
  observer.observe({ type: 'longtask' });
  const frame = () => new Promise(requestAnimationFrame);
  const start = await frame();
  let prev = start;
  do {
    s.scrollTop = (s.scrollHeight - s.clientHeight) * Math.min(1, (prev - start) / 3000);
    const now = await frame();
    frames.push(now - prev);
    prev = now;
  } while (prev - start < 3000);
  tasks.push(...observer.takeRecords());
  observer.disconnect();
  if (s.scrollTop < s.clientHeight) throw new Error('Stream did not scroll');
  return { fps: frames.length * 1000 / (prev - start), p95Ms: frames.sort((a, b) => a - b)[Math.ceil(frames.length * .95) - 1],
    longTasks: tasks.length, tbtMs: tasks.reduce((sum, task) => sum + Math.max(0, task.duration - 50), 0) };
}
async function run() {
  const env = { ...process.env, HOSTLET_PORT: '0', HOSTLET_HOST: '127.0.0.1', HOSTLET_HOME: join(root, 'host'),
    HOSTLET_LOG: '', HOSTLET_LISTEN: '', HOSTLET_TOPICS_DIR: '' };
  const url = await launch(process.execPath, ['--conditions=source', 'src/main.ts', '--home', env.HOSTLET_HOME],
    /hostlet is running at (http:\/\/127\.0\.0\.1:\d+) /, env);
  const ids = await seed(url);
  const port = await launch(chrome, ['--headless', '--disable-background-networking', '--no-first-run',
    '--window-size=1440,960', '--remote-debugging-port=0', '--user-data-dir=' + join(root, 'chrome'), 'about:blank'],
    /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
  const send = await connect(port);
  async function evaluate(expression) {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  }
  const call = (fn, ...args) => evaluate('(' + fn + ')(...' + JSON.stringify(args) + ')');
  const metrics = async () => Object.fromEntries((await send('Performance.getMetrics')).metrics.map(m => [m.name, m.value]));
  await send('Performance.enable');
  await send('Page.navigate', { url: url + '/#chat-' + ids.at(-6) });
  for (let n = 0; n < 100; n++) {
    if (await evaluate('typeof streamRoot === "function" && !!streamRoot() && HL.topic?.id === ' + JSON.stringify(ids.at(-6)))) break;
    if (n === 99) throw new Error('Console did not open the starting topic');
    await wait(100);
  }
  await wait(500);
  const cold = [], hot = [], anchors = new Map(), load = loadavg()[0];
  for (const id of ids.slice(-5)) {
    const a = await metrics(), sample = await call(switchTopic, id), b = await metrics();
    cold.push({ ...sample, layouts: b.LayoutCount - a.LayoutCount, styles: b.RecalcStyleCount - a.RecalcStyleCount });
    anchors.set(id, await call(setAnchor));
  }
  for (const [id, anchor] of anchors) hot.push(await call(switchTopic, id, anchor));
  const scroll = await call(scrollFloor);
  const median = (rows, key) => rows.map(r => r[key]).sort((a, b) => a - b)[2];
  const summary = { coldMs: median(cold, 'firstMs'), layouts: median(cold, 'layouts'), styles: median(cold, 'styles'),
    maxTravelPx: Math.max(...cold.map(r => r.travelPx)), hotMs: median(hot, 'firstMs'),
    maxFirstErrorPx: Math.max(...hot.map(r => r.firstErrorPx)), maxErrorPx: Math.max(...hot.map(r => r.errorPx)), ...scroll };
  const report = { chrome: (await send('Browser.getVersion')).product, load, summary, cold, hot };
  if (save) await writeFile(save, JSON.stringify(report, null, 2) + '\n');
  console.log(report.chrome, 'load1', load, '5 × 80 messages');
  console.table(Object.entries(summary).map(([metric, value]) => ({ metric, value: +value.toFixed(2),
    ...(before && { before: +before.summary[metric].toFixed(2), delta: +(value - before.summary[metric]).toFixed(2) }) })));
}

try {
  await run();
} finally {
  socket?.close();
  await Promise.all(children.map(async child => {
    if (!child.pid || child.exitCode !== null || child.signalCode) return;
    const done = once(child, 'exit');
    child.kill();
    const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
    await done;
    clearTimeout(timer);
  }));
  await rm(root, { recursive: true, force: true, maxRetries: 4 });
}

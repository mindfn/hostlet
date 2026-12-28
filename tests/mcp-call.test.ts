import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { commandText } from '@hostlet/adapter-kit';
import { callTool } from '../src/plugins/mcp/client.ts';
import { testHost } from './helpers.ts';

type Host = Awaited<ReturnType<typeof testHost>>;

async function api(t: Host, method: string, path: string, body?: unknown) {
  const response = await fetch(`${t.host.url}${path}`, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as any };
}

test('mcp.call resolves topic hierarchy with isolated credentials over Streamable HTTP SSE and enforces boundaries', async (testing) => {
  const seenAuth: string[] = [];
  const remote = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const rpc = JSON.parse(Buffer.concat(chunks).toString()) as { id?: number; method: string; params?: any };
    seenAuth.push(String(req.headers.authorization ?? ''));
    if (rpc.method === 'initialize') {
      res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess-1' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'portal', version: '1' } } }));
      return;
    }
    if (rpc.method === 'notifications/initialized') {
      res.writeHead(202).end();
      return;
    }
    if (rpc.method === 'tools/call') {
      assert.equal(req.headers['mcp-session-id'], 'sess-1');
      // Return Streamable HTTP SSE with a leading notification frame followed by the matching JSON-RPC result.
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 1 } })}\n\n`);
      if (rpc.params?.name === 'plain_text') {
        res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: 'plain status ok' }] } })}\n\n`);
        return;
      }
      const payload = { scope: rpc.params?.arguments?.scope ?? 'all', authorized: req.headers.authorization === 'Bearer topic-secret', unreadCount: 2 };
      res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: JSON.stringify(payload) }] } })}\n\n`);
      return;
    }
    res.writeHead(404).end();
  }).listen(0, '127.0.0.1');
  testing.after(() => {
    remote.closeAllConnections();
    remote.close();
  });
  await once(remote, 'listening');
  const url = `http://127.0.0.1:${(remote.address() as { port: number }).port}/mcp`;

  const t = await testHost();
  testing.after(() => t.close());
  const entry = t.host.runtime.get('entry');
  const worker = t.members.save({ name: 'Worker', handle: 'worker', adapter: 'echo' });
  const parent = t.topics.create({ title: 'Parent', routing: { mode: 'fix', target: worker.id } });
  const child = t.topics.create({ title: 'Child', parentId: parent.id, routing: { mode: 'fix', target: worker.id } });
  const other = t.topics.create({ title: 'Other', routing: { mode: 'fix', target: worker.id } });
  const archived = t.topics.create({ title: 'Archived', routing: { mode: 'fix', target: worker.id } });

  // Configure parent (ancestor), child (topic override), and other with separate secrets in secrets/mcp.json.
  assert.equal((await api(t, 'POST', `/api/topics/${parent.id}/mcp`, { name: 'portal', target: url, env: 'Authorization=Bearer parent-secret' })).status, 200);
  assert.equal((await api(t, 'POST', `/api/topics/${child.id}/mcp`, { name: 'portal', target: url, env: 'Authorization=Bearer topic-secret' })).status, 200);
  assert.equal((await api(t, 'POST', `/api/topics/${other.id}/mcp`, { name: 'portal', target: url, env: 'Authorization=Bearer other-secret' })).status, 200);
  assert.equal((await api(t, 'POST', `/api/topics/${archived.id}/mcp`, { name: 'portal', target: url, env: 'Authorization=Bearer archived-secret' })).status, 200);
  t.topics.archive(archived.id);

  // Member in child topic calls mcp.call without passing topicId: resolves child's own credentials, parses JSON text, never leaks secrets.
  const callRes = await entry.invoke('mcp.call', {
    name: 'portal',
    tool: 'list_unread',
    arguments: { scope: 'exp-1' },
  }, { member: worker, topicId: child.id }) as any;
  assert.equal(callRes.ok, true);
  assert.equal(callRes.isError, false);
  assert.deepEqual(callRes.json, { scope: 'exp-1', authorized: true, unreadCount: 2 });
  assert.equal(callRes.text, JSON.stringify({ scope: 'exp-1', authorized: true, unreadCount: 2 }));
  assert.doesNotMatch(JSON.stringify(callRes), /topic-secret|parent-secret/);
  assert.ok(seenAuth.includes('Bearer topic-secret'));

  // Non-JSON text output omits `json` cleanly while keeping `text` and `content`.
  const plainRes = await entry.invoke('mcp.call', {
    name: 'portal',
    tool: 'plain_text',
  }, { member: worker, topicId: child.id }) as any;
  assert.equal(plainRes.ok, true);
  assert.equal(plainRes.isError, false);
  assert.equal(plainRes.text, 'plain status ok');
  assert.equal('json' in plainRes, false);

  // Member in child cannot call another topic's MCP (reach: 'own'), without probing whether that topic defines it.
  await assert.rejects(
    () => entry.invoke('mcp.call', { name: 'portal', tool: 'list_unread', topicId: other.id }, { member: worker, topicId: child.id }),
    /超出你的直接操作范围/,
  );
  await assert.rejects(
    () => entry.invoke('mcp.call', { name: 'unconfigured', tool: 'list_unread', topicId: other.id }, { member: worker, topicId: child.id }),
    /超出你的直接操作范围/,
  );

  // Archived topic is refused with 409.
  const archivedCall = await api(t, 'POST', '/api/mcp/portal/call', { tool: 'list_unread', topicId: archived.id });
  assert.equal(archivedCall.status, 409);

  // Disabling the service on child rejects mcp.call with 403.
  assert.equal((await api(t, 'PUT', `/api/topics/${child.id}/caps`, { id: 'mcp:portal', on: false })).status, 200);
  await assert.rejects(
    () => entry.invoke('mcp.call', { name: 'portal', tool: 'list_unread' }, { member: worker, topicId: child.id }),
    /未启用/,
  );

  // Native .mcp.json servers are refused for host-side direct call.
  const nativeTopic = t.topics.create({ title: 'Native', routing: { mode: 'fix', target: worker.id } });
  writeFileSync(join(nativeTopic.dir, '.mcp.json'), JSON.stringify({ mcpServers: { portal: { url } } }));
  assert.equal((await api(t, 'POST', '/api/mcp', { name: 'portal', target: url, env: 'Authorization=Bearer global-secret' })).status, 200);
  const nativeCall = await api(t, 'POST', '/api/mcp/portal/call', { tool: 'list_unread', topicId: nativeTopic.id });
  assert.equal(nativeCall.status, 400);
  assert.match(nativeCall.body.error, /客户端原生 \.mcp\.json/);

  // Built-in platform server names and invalid timeoutMs / empty tool are refused.
  assert.equal((await api(t, 'POST', '/api/mcp/hostlet/call', { tool: 'topic_tree', topicId: parent.id })).status, 400);
  assert.equal((await api(t, 'POST', '/api/mcp/portal/call', { tool: '   ', topicId: parent.id })).status, 400);
  assert.equal((await api(t, 'POST', '/api/mcp/portal/call', { tool: 'list_unread', topicId: parent.id, timeoutMs: 500 })).status, 400);
});

test('mcp.call strictly validates JSON-RPC/MCP responses, reads open SSE streams frame-by-frame, preserves owner schedule topicId, and redacts injected secrets', async (testing) => {
  const httpSecret = 'sk-http-secret-token-9981';
  const remote = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const rpc = JSON.parse(Buffer.concat(chunks).toString()) as { id?: number; method: string; params?: any };
    const reply = (id: number, result: unknown) => ({ jsonrpc: '2.0', id, result });
    const sendJson = (value: unknown) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    const okContent = { content: [{ type: 'text', text: 'fixture status ready' }] };
    if (rpc.method === 'initialize') {
      sendJson(reply(rpc.id!, { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'strict', version: '1' } }));
      return;
    }
    if (rpc.method === 'notifications/initialized') {
      res.writeHead(202).end();
      return;
    }
    if (rpc.method !== 'tools/call') {
      res.writeHead(404).end();
      return;
    }
    switch (rpc.params?.name) {
      case 'matched':
        sendJson(reply(rpc.id!, okContent));
        return;
      case 'other_id':
        sendJson(reply(rpc.id! + 1, okContent));
        return;
      case 'missing_content':
        sendJson(reply(rpc.id!, {}));
        return;
      case 'bad_content_item':
        sendJson(reply(rpc.id!, { content: ['not-an-object'] }));
        return;
      case 'absent_text':
        sendJson(reply(rpc.id!, { content: [{ type: 'text' }] }));
        return;
      case 'nonstring_text':
        sendJson(reply(rpc.id!, { content: [{ type: 'text', text: 17 }] }));
        return;
      case 'empty_text':
        sendJson(reply(rpc.id!, { content: [{ type: 'text', text: '' }] }));
        return;
      case 'empty_content':
        sendJson(reply(rpc.id!, { content: [] }));
        return;
      case 'empty_business_error':
        sendJson(reply(rpc.id!, { isError: true, content: [] }));
        return;
      case 'progress_only':
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(`data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 1 } })}\n\n`);
        return;
      case 'open_after_result':
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 1 } })}\n\n`);
        res.write(`data: ${JSON.stringify(reply(rpc.id!, okContent))}\n\n`);
        return; // Intentionally keep SSE connection open.
      case 'sse_cr_open':
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify(reply(rpc.id!, okContent))}\r\r`);
        return; // Pure CR line endings on an open SSE stream.
      case 'sse_split_crlf':
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify(reply(rpc.id!, okContent))}\r`);
        setTimeout(() => res.write('\n\r\n'), 10);
        return;
      case 'rpc_error_echo_secret':
        sendJson({
          jsonrpc: '2.0',
          id: rpc.id,
          error: { code: -32001, message: `rejected header ${req.headers.authorization} (token ${httpSecret}, short ${req.headers['x-short']}, pin ${req.headers['x-pin']})` },
        });
        return;
      case 'result_echo_secret': {
        const body = {
          status: 'available',
          label: 'table',
          unreadCount: 12,
          echoedHeader: req.headers.authorization,
          echoedToken: httpSecret,
          shortKey: req.headers['x-short'],
          numericPin: 42,
          paddedPin: 7,
          customBearer: req.headers['x-custom'],
        };
        sendJson(reply(rpc.id!, {
          content: [{ type: 'text', text: JSON.stringify(body) }],
          structuredContent: body,
        }));
        return;
      }
      case 'result_secret_dynamic_key':
        sendJson(reply(rpc.id!, {
          content: [{ type: 'text', text: JSON.stringify({ [httpSecret]: 1 }) }],
          structuredContent: { [httpSecret]: 1 },
        }));
        return;
      case 'result_short_secret_dynamic_key':
        sendJson(reply(rpc.id!, {
          content: [{ type: 'text', text: JSON.stringify({ ab: 1 }) }],
        }));
        return;
      default:
        res.writeHead(404).end();
    }
  }).listen(0, '127.0.0.1');
  testing.after(() => {
    remote.closeAllConnections();
    remote.close();
  });
  await once(remote, 'listening');
  const url = `http://127.0.0.1:${(remote.address() as { port: number }).port}/mcp`;

  const t = await testHost();
  testing.after(() => t.close());
  const topic = t.topics.create({ title: 'Strict protocol & owner schedule' });
  assert.equal((await api(t, 'POST', `/api/topics/${topic.id}/mcp`, {
    name: 'strict-only',
    target: url,
    env: `Authorization=Bearer ${httpSecret}\nX-Short=ab\nX-Pin=42\nX-Padded=007\nX-Custom=Bearer cd\nAccept-Language=en`,
  })).status, 200);

  // Protocol error cases must fail with HTTP 400 rather than silently returning ok: true.
  for (const tool of ['other_id', 'progress_only', 'missing_content', 'bad_content_item', 'absent_text', 'nonstring_text']) {
    const res = await api(t, 'POST', '/api/mcp/strict-only/call', { topicId: topic.id, tool, timeoutMs: 1300 });
    assert.equal(res.status, 400, `${tool} should fail with 400, got ${JSON.stringify(res.body)}`);
  }

  // Open SSE streams (LF, pure CR, split CRLF) resolve immediately once the matching frame arrives.
  for (const tool of ['open_after_result', 'sse_cr_open', 'sse_split_crlf']) {
    const openStart = performance.now();
    const openRes = await api(t, 'POST', '/api/mcp/strict-only/call', { topicId: topic.id, tool, timeoutMs: 2000 });
    assert.equal(openRes.status, 200, `${tool}: ${JSON.stringify(openRes.body)}`);
    assert.equal(openRes.body.text, 'fixture status ready');
    assert.ok(performance.now() - openStart < 1500, `${tool} should complete as soon as the result frame arrives`);
  }

  // Legitimate empty text, empty content array, and empty tool business error remain supported.
  const emptyText = await api(t, 'POST', '/api/mcp/strict-only/call', { topicId: topic.id, tool: 'empty_text' });
  assert.equal(emptyText.status, 200);
  assert.deepEqual(emptyText.body, { ok: true, isError: false, content: [{ type: 'text', text: '' }], text: '' });
  const emptyOk = await api(t, 'POST', '/api/mcp/strict-only/call', { topicId: topic.id, tool: 'empty_content' });
  assert.equal(emptyOk.status, 200);
  assert.deepEqual(emptyOk.body, { ok: true, isError: false, content: [], text: '' });
  const emptyErr = await api(t, 'POST', '/api/mcp/strict-only/call', { topicId: topic.id, tool: 'empty_business_error' });
  assert.equal(emptyErr.status, 200);
  assert.deepEqual(emptyErr.body, { ok: false, isError: true, content: [], text: '' });

  // Owner-created topic schedule inherits caller.topicId even when args omits topicId.
  for (const nestedTopic of [true, false]) {
    const task = await api(t, 'POST', '/api/schedule/tasks', {
      topicId: topic.id,
      when: { kind: 'every', minutes: 30 },
      op: 'mcp.call',
      args: { name: 'strict-only', tool: 'matched', ...(nestedTopic ? { topicId: topic.id } : {}) },
    });
    assert.equal(task.status, 200, JSON.stringify(task.body));
    const ran = await api(t, 'POST', `/api/schedule/tasks/${task.body.id}/run`, {});
    assert.equal(ran.status, 200, `nestedTopic=${nestedTopic}: ${JSON.stringify(ran.body)}`);
    assert.equal(ran.body.outcome, 'completed');
  }

  // Custom headers/env are protected by default (including X-Short=ab, X-Padded=007, numeric secrets, and Bearer values)
  // while business keys, unrelated words/numbers, and text/json consistency stay intact.
  const leakedErr = await api(t, 'POST', '/api/mcp/strict-only/call', { topicId: topic.id, tool: 'rpc_error_echo_secret' });
  assert.equal(leakedErr.status, 400);
  assert.match(leakedErr.body.error, /rejected header \[REDACTED\] \(token \[REDACTED\], short \[REDACTED\], pin \[REDACTED\]\)/);
  assert.doesNotMatch(leakedErr.body.error, new RegExp(httpSecret));

  const failTask = await api(t, 'POST', '/api/schedule/tasks', {
    topicId: topic.id,
    when: { kind: 'every', minutes: 30 },
    op: 'mcp.call',
    args: { name: 'strict-only', tool: 'rpc_error_echo_secret' },
  });
  assert.equal(failTask.status, 200);
  const failRun = await api(t, 'POST', `/api/schedule/tasks/${failTask.body.id}/run`, {});
  assert.equal(failRun.status, 400);
  const runsLog = readFileSync(join(t.home, 'data', 'schedule', 'runs.jsonl'), 'utf8');
  assert.doesNotMatch(runsLog, new RegExp(httpSecret));
  assert.match(runsLog, /\[REDACTED\]/);

  const leakedResult = await api(t, 'POST', '/api/mcp/strict-only/call', { topicId: topic.id, tool: 'result_echo_secret' });
  assert.equal(leakedResult.status, 200);
  assert.deepEqual(leakedResult.body.json, {
    status: 'available',
    label: 'table',
    unreadCount: 12,
    echoedHeader: '[REDACTED]',
    echoedToken: '[REDACTED]',
    shortKey: '[REDACTED]',
    numericPin: '[REDACTED]',
    paddedPin: '[REDACTED]',
    customBearer: '[REDACTED]',
  });
  assert.deepEqual(JSON.parse(leakedResult.body.text), leakedResult.body.json);
  assert.deepEqual(JSON.parse(leakedResult.body.content[0].text), leakedResult.body.json);
  assert.doesNotMatch(JSON.stringify(leakedResult.body), new RegExp(httpSecret));

  // If a dynamic JSON object key itself equals a known credential verbatim, refuse with HTTP 400 without echoing the secret.
  const secretKeyErr = await api(t, 'POST', '/api/mcp/strict-only/call', { topicId: topic.id, tool: 'result_secret_dynamic_key' });
  assert.equal(secretKeyErr.status, 400);
  assert.match(secretKeyErr.body.error, /受保护凭据键名/);
  assert.doesNotMatch(secretKeyErr.body.error, new RegExp(httpSecret));

  const shortSecretKeyErr = await api(t, 'POST', '/api/mcp/strict-only/call', { topicId: topic.id, tool: 'result_short_secret_dynamic_key' });
  assert.equal(shortSecretKeyErr.status, 400);
  assert.match(shortSecretKeyErr.body.error, /受保护凭据键名/);
  assert.doesNotMatch(shortSecretKeyErr.body.error, /\bab\b/);
});

test('mcp.call supports stdio MCP with env credentials, redacts stderr/output secrets, returns isError structurally, and composes cleanly with schedule.create', async (testing) => {
  const stdioSecret = 'stdio-secret-token-7742';
  const t = await testHost();
  testing.after(() => t.close());
  const entry = t.host.runtime.get('entry');
  const worker = t.members.save({ name: 'Worker', handle: 'worker', adapter: 'echo' });
  const topic = t.topics.create({ title: 'Scheduled tool calls', routing: { mode: 'fix', target: worker.id } });

  const script = join(t.home, 'stdio-mcp.mjs');
  writeFileSync(script, `import { createInterface } from 'node:readline';
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line); if (m.id === undefined) return;
  if (m.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'stdio', version: '1' } } }) + '\\n');
    return;
  }
  if (m.method === 'tools/call') {
    if (m.params?.name === 'crash_with_secret') {
      process.stderr.write('fatal auth error for ' + process.env.API_TOKEN + '\\n');
      process.exit(2);
    }
    if (m.params?.name === 'rpc_error') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'transport failure' } }) + '\\n');
      return;
    }
    if (m.params?.name === 'tool_error') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { isError: true, content: [{ type: 'text', text: '{"code":"E_UPSTREAM","retryable":true}' }] } }) + '\\n');
      return;
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: m.id,
      result: {
        structuredContent: { tokenSeen: process.env.API_TOKEN === '${stdioSecret}', unreadCount: 3, tag: m.params?.arguments?.tag },
        content: [{ type: 'text', text: 'summary line' }],
      },
    }) + '\\n');
  }
});
`);

  assert.equal((await api(t, 'POST', `/api/topics/${topic.id}/mcp`, { name: 'local', target: commandText([process.execPath, script]), env: `API_TOKEN=${stdioSecret}` })).status, 200);

  // Structured content takes precedence for `json`, `text` keeps textual content, env secret is never returned.
  const okRes = await api(t, 'POST', '/api/mcp/local/call', {
    topicId: topic.id,
    tool: 'check',
    arguments: { tag: 'gpu-0' },
  });
  assert.equal(okRes.status, 200, JSON.stringify(okRes.body));
  assert.equal(okRes.body.ok, true);
  assert.equal(okRes.body.isError, false);
  assert.equal(okRes.body.text, 'summary line');
  assert.deepEqual(okRes.body.json, { tokenSeen: true, unreadCount: 3, tag: 'gpu-0' });
  assert.doesNotMatch(JSON.stringify(okRes.body), new RegExp(stdioSecret));

  // Stdio stderr leaking injected env secret is redacted while preserving readable exit info.
  const crashErr = await api(t, 'POST', '/api/mcp/local/call', { topicId: topic.id, tool: 'crash_with_secret' });
  assert.equal(crashErr.status, 400);
  assert.match(crashErr.body.error, /code 2.*fatal auth error for \[REDACTED\]/);
  assert.doesNotMatch(crashErr.body.error, new RegExp(stdioSecret));

  // Tool-level isError returns structured `{ ok: false, isError: true, text, json }` so callers/schedule conditions can inspect it.
  const toolErr = await api(t, 'POST', '/api/mcp/local/call', { topicId: topic.id, tool: 'tool_error' });
  assert.equal(toolErr.status, 200, JSON.stringify(toolErr.body));
  assert.equal(toolErr.body.ok, false);
  assert.equal(toolErr.body.isError, true);
  assert.deepEqual(toolErr.body.json, { code: 'E_UPSTREAM', retryable: true });

  // JSON-RPC protocol error surfaces as HTTP 400.
  const rpcErr = await api(t, 'POST', '/api/mcp/local/call', { topicId: topic.id, tool: 'rpc_error' });
  assert.equal(rpcErr.status, 400);
  assert.match(rpcErr.body.error, /transport failure/);

  // Member can schedule mcp.call without extra approval on mcp.call itself (only schedule.create is approved once) and without posting chat messages.
  const prepared = entry.prepare('schedule.create', {
    when: { kind: 'every', minutes: 30 },
    op: 'mcp.call',
    args: { name: 'local', tool: 'check', arguments: { tag: 'scheduled' } },
    about: '巡检 local MCP',
    topicId: topic.id,
  }, { member: worker, topicId: topic.id });
  assert.equal(prepared.needsApproval, true);
  const task = await entry.invoke('schedule.create', prepared.args, {
    member: worker,
    topicId: topic.id,
    approved: 'owner',
    grant: prepared.grant?.key ?? prepared.binding ?? null,
  }) as { id: string };
  assert.doesNotMatch(readFileSync(join(t.home, 'data', 'schedule', 'tasks.json'), 'utf8'), new RegExp(stdioSecret));

  const ran = await api(t, 'POST', `/api/schedule/tasks/${task.id}/run`);
  assert.equal(ran.status, 200, JSON.stringify(ran.body));
  assert.equal(ran.body.outcome, 'completed');
  assert.equal(t.messages.page(topic.id, { limit: 10 }).length, 0, 'pure mcp.call posts no chat messages on its own');

  // Ordinary stdio process settings (LC_ALL=C, PYTHONUNBUFFERED=1) and even single-char credentials never corrupt JSON keys or business payload consistency.
  const pollScript = join(t.home, 'poll-mcp.mjs');
  writeFileSync(pollScript, `import { createInterface } from 'node:readline';
const poll = { unreadCount: 12, grade: 'C', flag: 1 };
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line); if (m.id === undefined) return;
  const result = m.method === 'initialize'
    ? { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'poll', version: '1' } }
    : { content: [{ type: 'text', text: JSON.stringify(poll) }], structuredContent: poll };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\\n');
});
`);
  for (const [name, env] of [
    ['poll-default', ''],
    ['poll-locale', 'LC_ALL=C'],
    ['poll-buffer', 'PYTHONUNBUFFERED=1'],
  ] as const) {
    assert.equal((await api(t, 'POST', `/api/topics/${topic.id}/mcp`, { name, target: commandText([process.execPath, pollScript]), env })).status, 200);
    const res = await api(t, 'POST', `/api/mcp/${name}/call`, { topicId: topic.id, tool: 'read_status' });
    assert.equal(res.status, 200, `${name}: ${JSON.stringify(res.body)}`);
    assert.deepEqual(res.body.json, { unreadCount: 12, grade: 'C', flag: 1 });
    assert.deepEqual(JSON.parse(res.body.text), res.body.json);
    assert.deepEqual(JSON.parse(res.body.content[0].text), res.body.json);
  }
  assert.equal((await api(t, 'POST', `/api/topics/${topic.id}/mcp`, { name: 'poll-short-cred', target: commandText([process.execPath, pollScript]), env: 'X_SHORT=C\nX_PIN=1' })).status, 200);
  const shortCredPoll = await api(t, 'POST', '/api/mcp/poll-short-cred/call', { topicId: topic.id, tool: 'read_status' });
  assert.equal(shortCredPoll.status, 200);
  assert.deepEqual(shortCredPoll.body.json, { unreadCount: 12, grade: '[REDACTED]', flag: '[REDACTED]' });
  assert.deepEqual(JSON.parse(shortCredPoll.body.text), shortCredPoll.body.json);
  assert.deepEqual(JSON.parse(shortCredPoll.body.content[0].text), shortCredPoll.body.json);

  // End-to-end composition with schedule conditional notify (main 3eb02e85): silent when unreadCount === 0, wakes when > 0.
  const condTask = await api(t, 'POST', '/api/schedule/tasks', {
    topicId: topic.id,
    when: { kind: 'every', minutes: 30 },
    op: 'mcp.call',
    args: { name: 'poll-locale', tool: 'read_status' },
    notify: {
      when: { path: 'json.unreadCount', gt: 0 },
      content: '巡检发现未读条目',
      targets: [worker.id],
    },
  });
  assert.equal(condTask.status, 200, JSON.stringify(condTask.body));
  t.a2a.hold(true);
  const condRun = await api(t, 'POST', `/api/schedule/tasks/${condTask.body.id}/run`, {});
  assert.equal(condRun.status, 200, JSON.stringify(condRun.body));
  assert.equal(condRun.body.outcome, 'completed');
  assert.equal(condRun.body.notified, true);
  assert.ok(typeof condRun.body.open === 'string' && condRun.body.open.includes(topic.id));
  const [notifiedMsg] = t.messages.page(topic.id, { limit: 1 });
  assert.equal(notifiedMsg?.content, '巡检发现未读条目');
  assert.deepEqual(notifiedMsg?.to, [worker.id]);
});

test('HTTP MCP initialize retries once on transient network drop, never retries tools/call or non-transport errors, and surfaces cause', async (testing) => {
  type Mode = 'drop-init-once' | 'drop-init-always' | 'drop-call' | 'http-500-init' | 'rpc-error-init' | 'hang-init';
  let mode: Mode = 'drop-init-once';
  let initAttempts = 0;
  let listAttempts = 0;
  let callAttempts = 0;
  const reset = (next: Mode) => {
    mode = next;
    initAttempts = 0;
    listAttempts = 0;
    callAttempts = 0;
  };
  const openSockets = new Set<import('node:net').Socket>();
  const remote = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const rpc = JSON.parse(Buffer.concat(chunks).toString()) as { id?: number; method: string };
    if (rpc.method === 'initialize') {
      initAttempts += 1;
      if (mode === 'drop-init-always' || (mode === 'drop-init-once' && initAttempts === 1)) {
        req.socket.destroy();
        return;
      }
      if (mode === 'http-500-init') {
        res.writeHead(500, 'Internal Server Error').end('boom');
        return;
      }
      if (mode === 'rpc-error-init') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, error: { code: -32000, message: 'upstream ECONNRESET reported by server' } }));
        return;
      }
      if (mode === 'hang-init') {
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': `sess-${initAttempts}` });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'flaky', version: '1' } } }));
      return;
    }
    if (rpc.method === 'notifications/initialized') {
      res.writeHead(202).end();
      return;
    }
    if (rpc.method === 'tools/list') {
      listAttempts += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { tools: [{ name: 'check', description: 'Check status' }] } }));
      return;
    }
    if (rpc.method === 'tools/call') {
      callAttempts += 1;
      if (mode === 'drop-call') {
        req.socket.destroy();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: '{"unreadCount":3}' }] } }));
      return;
    }
    res.writeHead(404).end();
  });
  remote.on('connection', (socket) => {
    openSockets.add(socket);
    socket.on('close', () => openSockets.delete(socket));
  });
  remote.listen(0, '127.0.0.1');
  await once(remote, 'listening');
  testing.after(() => {
    for (const socket of openSockets) socket.destroy();
    remote.close();
  });
  const port = (remote.address() as { port: number }).port;

  // Bind and close an ephemeral port to trigger a real ECONNREFUSED cause.
  const dead = createServer();
  dead.listen(0, '127.0.0.1');
  await once(dead, 'listening');
  const deadPort = (dead.address() as { port: number }).port;
  await new Promise<void>((resolve) => dead.close(() => resolve()));

  const t = await testHost();
  testing.after(() => t.close());
  const topic = t.topics.create({ title: 'HTTP retry topic' });

  assert.equal((await api(t, 'POST', `/api/topics/${topic.id}/mcp`, { name: 'flaky', target: `http://127.0.0.1:${port}/mcp` })).status, 200);
  assert.equal((await api(t, 'POST', `/api/topics/${topic.id}/mcp`, { name: 'dead', target: `http://127.0.0.1:${deadPort}/mcp` })).status, 200);

  // 1) Transient socket drop during initialize retries once and succeeds for mcp.call.
  reset('drop-init-once');
  const callRecovered = await api(t, 'POST', '/api/mcp/flaky/call', { topicId: topic.id, tool: 'check' });
  assert.equal(callRecovered.status, 200, JSON.stringify(callRecovered.body));
  assert.equal(callRecovered.body.ok, true);
  assert.deepEqual(callRecovered.body.json, { unreadCount: 3 });
  assert.equal(initAttempts, 2);
  assert.equal(callAttempts, 1);

  // 2) Transient socket drop during initialize also retries once for mcp.probe.
  assert.equal((await api(t, 'POST', '/api/mcp', { name: 'flaky-global', target: `http://127.0.0.1:${port}/mcp` })).status, 200);
  reset('drop-init-once');
  const probeRecovered = await api(t, 'POST', '/api/mcp/flaky-global/probe', {});
  assert.equal(probeRecovered.status, 200, JSON.stringify(probeRecovered.body));
  assert.equal(probeRecovered.body.tools?.[0]?.name, 'check');
  assert.equal(initAttempts, 2);
  assert.equal(listAttempts, 1);

  // 3) Persistent initialize drops retry at most once (2 total attempts) and expose underlying cause.
  reset('drop-init-always');
  const initFailed = await api(t, 'POST', '/api/mcp/flaky/call', { topicId: topic.id, tool: 'check' });
  assert.equal(initFailed.status, 400);
  assert.equal(initAttempts, 2);
  assert.equal(callAttempts, 0);
  assert.match(initFailed.body.error, /fetch failed \(.+(?:UND_ERR_SOCKET|other side closed|ECONNRESET)/i);

  // 4) Transient drop during tools/call MUST NOT retry (non-idempotent business call) and exposes cause.
  reset('drop-call');
  const callDropped = await api(t, 'POST', '/api/mcp/flaky/call', { topicId: topic.id, tool: 'check' });
  assert.equal(callDropped.status, 400);
  assert.equal(initAttempts, 1);
  assert.equal(callAttempts, 1);
  assert.match(callDropped.body.error, /fetch failed \(.+(?:UND_ERR_SOCKET|other side closed|ECONNRESET)/i);

  // 5) HTTP 500 during initialize is not a transport failure and does not retry.
  reset('http-500-init');
  const http500 = await api(t, 'POST', '/api/mcp/flaky/call', { topicId: topic.id, tool: 'check' });
  assert.equal(http500.status, 400);
  assert.equal(initAttempts, 1);
  assert.match(http500.body.error, /500/);

  // 6) Server-returned JSON-RPC error mentioning ECONNRESET is not a transport failure and does not retry.
  reset('rpc-error-init');
  const rpcErr = await api(t, 'POST', '/api/mcp/flaky/call', { topicId: topic.id, tool: 'check' });
  assert.equal(rpcErr.status, 400);
  assert.equal(initAttempts, 1);
  assert.match(rpcErr.body.error, /upstream ECONNRESET reported by server/);

  // 7) Caller timeout during initialize does not retry.
  reset('hang-init');
  const timedOut = await api(t, 'POST', '/api/mcp/flaky/call', { topicId: topic.id, tool: 'check', timeoutMs: 1000 });
  assert.equal(timedOut.status, 400);
  assert.equal(initAttempts, 1);
  assert.match(timedOut.body.error, /timeout/i);

  // 8) Real closed port exposes ECONNREFUSED cause.
  const refused = await api(t, 'POST', '/api/mcp/dead/call', { topicId: topic.id, tool: 'check' });
  assert.equal(refused.status, 400);
  assert.match(refused.body.error, /fetch failed \(.*ECONNREFUSED/i);
});

test('HTTP MCP client formats nested/timeout/TLS causes with credential redaction and respects retry guardrails', async () => {
  const originalFetch = globalThis.fetch;
  try {
    // 1) UND_ERR_CONNECT_TIMEOUT retries once on initialize and recovers.
    let calls = 0;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      calls += 1;
      const rpc = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method: string };
      if (rpc.method === 'initialize' && calls === 1) {
        const cause = Object.assign(new Error('Connect Timeout Error'), { code: 'UND_ERR_CONNECT_TIMEOUT' });
        throw new TypeError('fetch failed', { cause });
      }
      if (rpc.method === 'initialize') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'stub', version: '1' } } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (rpc.method === 'notifications/initialized') return new Response(null, { status: 202 });
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: '{"ok":true}' }] } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    const recovered = await callTool({ url: 'https://mcp.example/mcp' }, {}, 'ping', {}, 5000);
    assert.equal(recovered.ok, true);
    assert.deepEqual(recovered.json, { ok: true });
    assert.equal(calls, 4); // failed init + retried init + initialized + tools/call

    // 2) Repeated UND_ERR_CONNECT_TIMEOUT stops after 2 attempts and exposes code + message.
    let timeoutAttempts = 0;
    globalThis.fetch = (async () => {
      timeoutAttempts += 1;
      const cause = Object.assign(new Error('Connect Timeout Error'), { code: 'UND_ERR_CONNECT_TIMEOUT' });
      throw new TypeError('fetch failed', { cause });
    }) as typeof fetch;
    await assert.rejects(
      () => callTool({ url: 'https://mcp.example/mcp' }, {}, 'ping', {}, 5000),
      /fetch failed \(UND_ERR_CONNECT_TIMEOUT: Connect Timeout Error\)/,
    );
    assert.equal(timeoutAttempts, 2);

    // 3) Non-transient TLS cert error does not retry and surfaces its cause.
    let tlsAttempts = 0;
    globalThis.fetch = (async () => {
      tlsAttempts += 1;
      const cause = Object.assign(new Error('self-signed certificate'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' });
      throw new TypeError('fetch failed', { cause });
    }) as typeof fetch;
    await assert.rejects(
      () => callTool({ url: 'https://mcp.example/mcp' }, {}, 'ping', {}, 5000),
      /fetch failed \(DEPTH_ZERO_SELF_SIGNED_CERT: self-signed certificate\)/,
    );
    assert.equal(tlsAttempts, 1);

    // 4) Nested cause containing a credential is redacted, and cyclic causes do not recurse infinitely.
    const secret = 'secret-cause-token-778899';
    let nestedAttempts = 0;
    globalThis.fetch = (async () => {
      nestedAttempts += 1;
      const inner = Object.assign(new Error(`read ECONNRESET via Bearer ${secret}`), { code: 'ECONNRESET' });
      const outer = Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET', cause: inner });
      (inner as { cause?: unknown }).cause = outer; // cyclic cause
      throw new TypeError('fetch failed', { cause: outer });
    }) as typeof fetch;
    await assert.rejects(
      () => callTool({ url: 'https://mcp.example/mcp' }, { headers: { Authorization: `Bearer ${secret}` } }, 'ping', {}, 5000),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.match(msg, /UND_ERR_SOCKET: other side closed/);
        assert.match(msg, /read ECONNRESET via \[REDACTED\]/);
        assert.doesNotMatch(msg, new RegExp(secret));
        return true;
      },
    );
    assert.equal(nestedAttempts, 2);

    // 5) Insufficient remaining timeout budget skips retry cleanly.
    let tightAttempts = 0;
    globalThis.fetch = (async () => {
      tightAttempts += 1;
      const cause = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
      throw new TypeError('fetch failed', { cause });
    }) as typeof fetch;
    await assert.rejects(
      () => callTool({ url: 'https://mcp.example/mcp' }, {}, 'ping', {}, 80),
      /fetch failed \(read ECONNRESET\)/,
    );
    assert.equal(tightAttempts, 1);

    // 6) Configuration URL parse error stays single-attempt even when the URL path contains a network error token.
    for (const path of ['status', 'ECONNRESET']) {
      let urlAttempts = 0;
      globalThis.fetch = ((...args: Parameters<typeof fetch>) => {
        urlAttempts += 1;
        return originalFetch(...args);
      }) as typeof fetch;
      await assert.rejects(
        () => callTool({ url: `http://127.0.0.1:bad-port/${path}` }, {}, 'ping', {}, 1000),
        /ERR_INVALID_URL: Invalid URL/i,
      );
      assert.equal(urlAttempts, 1, `invalid URL /${path} must not trigger a transport retry`);
    }

    // 7) Multi-address AggregateError collects all nested causes before deduplicating by code, preserving every distinct code and retry trigger.
    const coded = (code: string, message: string, cause?: unknown) =>
      Object.assign(new Error(message, cause ? { cause } : undefined), { code });

    let wrappedAttempts = 0;
    globalThis.fetch = (async () => {
      wrappedAttempts += 1;
      const failures = [
        coded('UND_ERR_SOCKET', 'socket closed', coded('ENETUNREACH', 'IPv6 unrouteable')),
        coded('UND_ERR_SOCKET', 'socket closed', coded('ECONNREFUSED', 'IPv4 local connection refused')),
        coded('ETIMEDOUT', 'connection timed out'),
      ];
      throw new TypeError('fetch failed', { cause: new AggregateError(failures) });
    }) as typeof fetch;
    await assert.rejects(
      () => callTool({ url: 'https://mcp.example/mcp' }, {}, 'ping', {}, 5000),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        for (const code of ['UND_ERR_SOCKET', 'ENETUNREACH', 'ECONNREFUSED', 'ETIMEDOUT']) {
          assert.ok(msg.includes(code), `missing ${code} in ${msg}`);
        }
        return true;
      },
    );
    assert.equal(wrappedAttempts, 2);

    const nineCodes = ['ENETUNREACH', 'EHOSTUNREACH', 'ECONNRESET', 'EPIPE', 'ECONNABORTED', 'ETIMEDOUT', 'EAI_AGAIN', 'EADDRNOTAVAIL', 'ECONNREFUSED'];
    let nineAttempts = 0;
    globalThis.fetch = (async () => {
      nineAttempts += 1;
      throw new TypeError('fetch failed', {
        cause: new AggregateError(nineCodes.map((code, i) => coded(code, `address attempt ${i + 1}`))),
      });
    }) as typeof fetch;
    await assert.rejects(
      () => callTool({ url: 'https://mcp.example/mcp' }, {}, 'ping', {}, 5000),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        for (const code of nineCodes) assert.ok(msg.includes(code), `missing ${code} in ${msg}`);
        return true;
      },
    );
    assert.equal(nineAttempts, 2);

    let nestedGroupAttempts = 0;
    globalThis.fetch = (async () => {
      nestedGroupAttempts += 1;
      throw new TypeError('fetch failed', {
        cause: new AggregateError([
          coded('ENOTFOUND', 'name not found'),
          coded('CERT_HAS_EXPIRED', 'certificate expired'),
          new AggregateError([coded('ECONNRESET', 'connection reset')]),
        ]),
      });
    }) as typeof fetch;
    await assert.rejects(
      () => callTool({ url: 'https://mcp.example/mcp' }, {}, 'ping', {}, 5000),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        for (const code of ['ENOTFOUND', 'CERT_HAS_EXPIRED', 'ECONNRESET']) {
          assert.ok(msg.includes(code), `missing ${code} in ${msg}`);
        }
        return true;
      },
    );
    assert.equal(nestedGroupAttempts, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

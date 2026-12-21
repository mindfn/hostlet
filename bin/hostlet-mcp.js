#!/usr/bin/env node
import { request } from 'node:http';
import { createInterface } from 'node:readline';

// A host on a local socket has no address an MCP client can be given, so a member's client starts this instead:
// MCP over stdio (one JSON-RPC message per line) in, the same messages posted to the host's `/mcp/<server>` out.
// Usage: hostlet-mcp <server>, with HOSTLET_LISTEN (the host's socket) and HOSTLET_MCP_TOKEN in the environment.
const server = process.argv[2];
const socketPath = process.env.HOSTLET_LISTEN;
const token = process.env.HOSTLET_MCP_TOKEN;
// The key the host was started with, when it has one (always on Windows): every request over its socket carries it.
const key = process.env.HOSTLET_LISTEN_KEY;
if (!server || !socketPath || !token) {
  console.error('Usage: HOSTLET_LISTEN=<socket> HOSTLET_MCP_TOKEN=<token> hostlet-mcp <server>');
  process.exit(2);
}

const post = (body) => new Promise((resolve, reject) => {
  const req = request({
    // A connection per message: the bridge lives as long as the member's session, and a pooled connection the host
    // closed while idle fails the next call (EPIPE on Windows named pipes).
    socketPath, agent: false, method: 'POST', path: `/mcp/${encodeURIComponent(server)}`,
    headers: {
      host: 'app', ...(key ? { 'x-hostlet-key': key } : {}), authorization: `Bearer ${token}`, 'content-type': 'application/json',
      accept: 'application/json, text/event-stream', 'content-length': Buffer.byteLength(body),
    },
  }, (res) => {
    const chunks = [];
    res.on('data', (chunk) => chunks.push(chunk));
    res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
    res.on('error', reject);
  });
  req.on('error', reject);
  req.end(body);
});

const write = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
// Every request is answered, even when the host could not be reached, so the client is not left waiting.
const fail = (message, text) => {
  for (const one of Array.isArray(message) ? message : [message]) {
    if (one && one.id !== undefined && one.method) write({ jsonrpc: '2.0', id: one.id, error: { code: -32603, message: text } });
  }
};

const pending = new Set();
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on('line', (line) => {
  if (!line.trim()) return;
  let message;
  try { message = JSON.parse(line); }
  catch { return write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
  const job = post(line).then(({ status, text }) => {
    if (status < 200 || status >= 300) {
      let error = `HTTP ${status}`;
      try { error = JSON.parse(text).error ?? error; } catch { /* not JSON */ }
      return fail(message, error);
    }
    // Accepted notifications have no answer; a request that got none is still answered, with an error.
    if (!text.trim()) return fail(message, `empty answer from hostlet (HTTP ${status})`);
    write(JSON.parse(text)); // one line per message, whatever the host's formatting
  }, (error) => fail(message, `hostlet is not reachable: ${error.message}`)).catch((error) => fail(message, `bad answer from hostlet: ${error.message}`));
  pending.add(job);
  void job.finally(() => pending.delete(job));
});
// Leave only after every answer is out: the write callback runs once everything queued before it has been flushed.
lines.on('close', () => { void Promise.allSettled([...pending]).then(() => process.stdout.write('', () => process.exit(0))); });

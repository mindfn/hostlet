import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const manifestText = readFileSync(new URL('./manifest.json', import.meta.url), 'utf8');
const { pluginId, contractVersion } = JSON.parse(manifestText);
const digest = createHash('sha512').update(manifestText).update(readFileSync(new URL(import.meta.url))).digest('base64');
const hello = { pluginId, contractVersion, packageDigest: 'sha512-' + digest, wireVersion: '0.1.0' };
const pending = new Map();
let sequence = 0;

function write(frame) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
}

function request(method, input) {
  const id = 'plugin:' + ++sequence;
  const waiter = Promise.withResolvers();
  pending.set(id, waiter);
  write({ id, method, params: { meta: { deadlineUnixMs: Date.now() + 5_000 }, input } });
  return waiter.promise;
}

async function respond({ id, method, params: { input } }) {
  try {
    if (method === 'host.messaging.deliver') {
      appendFileSync('deliveries.jsonl', JSON.stringify(input) + '\n');
      write({ id, result: { deliveryId: input.deliveryId } });
      return;
    }
    if (method !== 'tools.call' || input.name !== 'bridge_publish') throw new Error('Unknown child callback');
    const topics = await request('topics.list', {});
    const topic = topics.find(({ id }) => id === input.topicId);
    assert.ok(topic, 'the host SDK returned the topic named by the tool invocation');
    const receipt = await request('messaging.send', {
      address: { kind: 'thread_handle', handle: topic.id },
      idempotencyKey: id,
      payload: {
        provenance: { epistemicStatus: 'user_intent' },
        elements: [{ kind: 'text', elementId: id + ':text', payload: { text: input.arguments.text } }],
      },
    });
    write({ id, result: { ...receipt, topicTitle: topic.title } });
  } catch (error) {
    write({ id, error: { code: -32603, message: error.message } });
  }
}

writeFileSync('pid', String(process.pid));
writeFileSync('deliveries.jsonl', '');
process.on('exit', (code) => writeFileSync('exit-code', String(code)));
const lines = createInterface({ input: process.stdin, terminal: false });
lines.on('line', (line) => {
  const frame = JSON.parse(line);
  if (frame.method) {
    void respond(frame);
  } else {
    const waiter = pending.get(frame.id);
    if (!waiter) return;
    pending.delete(frame.id);
    if (frame.error) waiter.reject(new Error(frame.error.message));
    else waiter.resolve(frame.result);
  }
});

const { bindingNonce, pluginInstanceId, brokerSessionId, ...accepted } = await request('broker.hello', hello);
assert.deepEqual(accepted, hello);
assert.ok(bindingNonce && pluginInstanceId && brokerSessionId);
assert.equal(await request('broker.ready', { bindingNonce }), null);

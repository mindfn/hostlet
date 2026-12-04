import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { mention, testDirectory, testHost, until } from './helpers.ts';

// A Claude Code that either knows `--system-prompt-snapshot` (modern) or stops at it like a release before it.
const fixture = `
import { appendFileSync } from 'node:fs';
const [log, kind, ...args] = process.argv.slice(2);
if (args.includes('--help')) {
  process.stdout.write('Usage: claude [options]\\n' + (kind === 'modern' ? '  --system-prompt-snapshot <on|off>\\n' : ''));
  process.exit(0);
}
appendFileSync(log, JSON.stringify(args) + '\\n');
if (kind === 'legacy' && args.includes('--system-prompt-snapshot')) {
  process.stderr.write("error: unknown option '--system-prompt-snapshot'\\n");
  process.exit(1);
}
const at = args.indexOf('--resume');
const session = at < 0 ? 'session-' + kind : args[at + 1];
const send = (line) => process.stdout.write(JSON.stringify(line) + '\\n');
process.stdin.resume();
process.stdin.on('end', () => {
  send({ type: 'system', subtype: 'init', session_id: session });
  send({ type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } });
  send({ type: 'result', subtype: 'success', session_id: session });
});
`;

test('Claude Code takes the turn\'s opening on resume where it knows the snapshot switch, and an earlier one starts as before', async (t) => {
  const dir = testDirectory('claude-opening-');
  const script = join(dir, 'claude.mjs');
  writeFileSync(script, fixture);
  const host = await testHost();
  t.after(() => host.close());
  const topic = host.topics.create({ title: 'Openings' }).id;
  const runs = (kind: string) => readFileSync(join(dir, kind + '.log'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as string[]);

  for (const kind of ['modern', 'legacy']) {
    const member = host.members.save({
      name: 'Claude ' + kind, adapter: 'claude',
      options: { command: `"${process.execPath}" "${script}" "${join(dir, kind + '.log')}" ${kind}` },
    });
    const done = () => host.a2a.turns(topic, { memberId: member.id }).filter(({ status }) => status === 'completed').length;
    host.say(topic, `${mention(member.handle)} first`);
    await until(() => done() === 1, `${kind} first turn`);
    host.say(topic, `${mention(member.handle)} again`);
    await until(() => done() === 2, `${kind} continued turn`);

    const [first, resumed] = runs(kind);
    assert.ok(first!.includes('--append-system-prompt') && resumed!.includes('--append-system-prompt'), 'the host hands over its opening');
    assert.equal(resumed![resumed!.indexOf('--resume') + 1], 'session-' + kind);
    for (const args of [first!, resumed!]) {
      if (kind === 'modern') assert.equal(args[args.indexOf('--system-prompt-snapshot') + 1], 'off');
      else assert.ok(!args.includes('--system-prompt-snapshot'), 'an earlier Claude Code is started as before');
    }
    assert.equal(host.a2a.turns(topic, { memberId: member.id }).filter(({ status }) => status === 'failed').length, 0);
  }
  assert.deepEqual(readdirSync(dir).sort(), ['claude.mjs', 'legacy.log', 'modern.log']);
});

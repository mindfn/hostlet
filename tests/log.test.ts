import assert from 'node:assert/strict';
import test from 'node:test';
import { log, setLogWriter } from '../src/core/util.ts';

test('log writes an error whose cause is cyclic with both the error and its cause', () => {
  const lines: string[] = [];
  const stop = setLogWriter((line) => lines.push(line));
  const original = console.log;
  console.log = () => {};
  try {
    const cause: Record<string, unknown> = { code: 'LOOP' };
    cause.self = cause;
    log('t', 'cyclic', new Error('outer', { cause }));
    const looped = new Error('looped') as Error & { cause?: unknown };
    looped.cause = looped;
    log('t', 'self', looped);
  } finally {
    console.log = original;
    stop();
  }
  assert.equal(lines.length, 2);
  assert.match(lines[0]!, /Error: outer[\s\S]*LOOP[\s\S]*Circular/);
  assert.match(lines[1]!, /Error: looped[\s\S]*Circular/);
});

#!/usr/bin/env node
import { appendFileSync } from 'node:fs';

// Replays the stream-json lines Claude Code 2.1.326 prints for a one-word turn under a subscription login.
const mode = process.env.HOSTLET_TEST_CLAUDE_MODE;
appendFileSync(process.env.HOSTLET_TEST_CLAUDE_TRACE!, `${JSON.stringify({
  args: process.argv.slice(2), configDir: process.env.CLAUDE_CONFIG_DIR ?? null,
})}\n`);
let input = '';
process.stdin.setEncoding('utf8').on('data', (chunk) => { input += chunk; }).on('end', async () => {
  const say = (line: object) => process.stdout.write(`${JSON.stringify(line)}\n`);
  say({ type: 'system', subtype: 'init', session_id: 's-quota', model: 'claude-haiku-5-5' });
  if (mode === 'logged-out') {
    say({ type: 'result', subtype: 'success', is_error: true, result: 'Not logged in · Please run /login' });
    process.exit(1);
  }
  await new Promise((resolve) => setTimeout(resolve, 100));
  say({ type: 'assistant', parent_tool_use_id: null, message: { id: 'msg_1', model: 'claude-haiku-5-5', content: [{ type: 'text', text: input ? 'Hello' : '' }] } });
  if (mode !== 'api-key') {
    say({
      type: 'rate_limit_event',
      rate_limit_info: {
        status: 'allowed', resetsAt: 1795955400, rateLimitType: 'five_hour', overageStatus: 'rejected', isUsingOverage: false,
        unifiedWindows: {
          five_hour: { utilization: 0.17, resetsAt: 1795955400, status: 'allowed' },
          seven_day: { utilization: 0.64, resetsAt: 1796043600, status: 'allowed' },
        },
      },
    });
  }
  say({ type: 'result', subtype: 'success', is_error: false, result: 'Hello' });
});

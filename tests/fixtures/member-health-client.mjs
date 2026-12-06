import { randomUUID } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

// A subprocess fixture using the CLI wire formats. Only the first call fails in the "once" cases.
const [protocol, scenario] = process.argv.slice(2);
// Answered like the CLI itself, without counting as a call.
if (process.argv.includes('--help')) {
  process.stdout.write('Usage: claude [options]\n');
  process.exit(0);
}
const lines = createInterface({ input: process.stdin, terminal: false });
const sessionId = randomUUID();
const send = (value) => process.stdout.write(JSON.stringify(value) + '\n');
const authBeforePrompt = scenario === 'startup-auth';
const mode = () => {
  if (!scenario.endsWith('-once')) return scenario;
  const marker = '.fixture-' + scenario;
  if (existsSync(marker)) return 'success';
  writeFileSync(marker, '');
  return scenario.slice(0, -5);
};
const reason = {
  account: 'Local fixture quota expired', 'account-cooldown': 'Local fixture quota resets soon',
  network: 'API Error: Connection refused (ECONNREFUSED)',
  provider: 'Local fixture model unavailable',
  unknown: 'The words quota, network and 429 are in a diagnostic',
};

if (protocol === 'claude') {
  for await (const _line of lines) { /* Read the prompt until stdin closes. */ }
  send({ type: 'system', subtype: 'init', session_id: sessionId });
  const kind = mode();
  const errors = { account: 'billing_error', network: 'server_error', 'network-timeout': 'server_error', provider: 'model_not_found' };
  if (authBeforePrompt) {
    send({ type: 'result', subtype: 'error_during_execution', is_error: true,
      startup_failure_reason: 'gateway_signin_required', errors: ['Sign in again'] });
  } else {
    const cause = kind === 'network' ? { api_error: 'connection_failed' } : {};
    const timeout = kind === 'network-timeout' ? { terminal_reason: 'api_error', api_error_status: null, result: 'Request timed out' } : {};
    send({ type: 'assistant', parent_tool_use_id: null, message: {
      id: randomUUID(), content: [{ type: 'text', text: kind === 'success' ? 'Local Claude finished' : 'Partial answer' }],
    }, ...(errors[kind] ? { error: errors[kind] } : {}), ...cause });
    if (kind === 'success') send({ type: 'assistant', parent_tool_use_id: 'subagent', error: 'billing_error', message: { content: [] } });
    send({ type: 'result', subtype: 'success', is_error: kind !== 'success', result: reason[kind] ?? 'Local Claude finished',
      ...(kind === 'unknown' ? { api_error_status: 429 } : {}), ...cause, ...timeout });
  }
} else {
  const envelope = (value) => send(protocol === 'acp' ? { jsonrpc: '2.0', ...value } : value);
  let threadId = sessionId;
  for await (const line of lines) {
    const { id, method, params } = JSON.parse(line);
    if (id === undefined) continue;
    const result = (result) => envelope({ id, result });
    const error = (code, message, data) => envelope({ id, error: { code, message, data } });
    const notify = (method, params) => envelope({ method, params });
    if (method === 'initialize') result({ protocolVersion: 1, agentCapabilities: {} });
    else if (method === 'thread/start' || method === 'thread/resume') {
      if (authBeforePrompt) error(-32600, 'Sign in again', { codexErrorInfo: 'unauthorized' });
      else {
        threadId = params.threadId ?? sessionId;
        result({ thread: { id: threadId }, model: 'local-codex' });
      }
    } else if (method === 'turn/start') {
      const kind = mode(), turnId = randomUUID();
      const codexErrorInfo = {
        account: 'usageLimitExceeded', 'account-cooldown': 'usageLimitExceeded', network: { httpConnectionFailed: { httpStatusCode: null } },
        provider: 'modelNotFound', unknown: { responseTooManyFailedAttempts: { httpStatusCode: 429 } },
      };
      result({ turn: { id: turnId } });
      notify('turn/started', { threadId, turn: { id: turnId } });
      if (kind === 'account-cooldown') notify('account/rateLimits/updated', { rateLimits: {
        primary: { usedPercent: 100, resetsAt: (Date.now() + 60_000) / 1000 }, secondary: { usedPercent: 20, resetsAt: (Date.now() + 120_000) / 1000 },
      } });
      notify('item/completed', { threadId, turnId,
        item: { id: randomUUID(), type: 'agentMessage', phase: 'final_answer', text: kind === 'success' ? 'Local Codex finished' : 'Partial answer' } });
      notify('turn/completed', { threadId, turn: { id: turnId,
        status: kind === 'success' ? 'completed' : kind === 'canceled' ? 'interrupted' : 'failed',
        ...(reason[kind] ? { error: { message: reason[kind], codexErrorInfo: codexErrorInfo[kind], additionalDetails: null } } : {}),
      } });
    } else if (method === 'session/new' || method === 'session/load') {
      if (authBeforePrompt) error(-32000, 'Authentication required');
      else {
        threadId = params.sessionId ?? sessionId;
        result({ sessionId: threadId });
      }
    } else if (method === 'session/prompt') {
      const kind = mode();
      if (kind === 'account') error(-32000, 'Authentication required');
      else if (kind === 'devin-rate-limit') error(-32011, 'You have reached the rate limit for this model.', { 'cognition.ai/errorKind': 'resource_exhausted', 'cognition.ai/retryable': true });
      else if (kind === 'devin-rate-limit-cooldown') error(-32011, 'You have reached the rate limit for this model.', { 'cognition.ai/errorKind': 'resource_exhausted', 'cognition.ai/retryable': true, 'cognition.ai/resetAfterMs': 60_000 });
      else if (kind === 'devin-unavailable') error(-32010, 'You have reached the rate limit for this model. Please try again later or switch to a different model.', { 'cognition.ai/errorKind': 'unavailable', 'cognition.ai/retryable': true });
      else if (kind === 'devin-permission') error(-32011, 'Subscription required', { 'cognition.ai/errorKind': 'permission_denied' });
      else if (kind === 'devin-unknown') error(-32603, reason.unknown, { 'cognition.ai/errorKind': 'unknown' });
      else if (kind === 'unknown') error(-32603, reason[kind], { status: 403 });
      else if (kind === 'network') error(-32603, reason[kind], { code: 'ECONNRESET' });
      else if (kind === 'provider') error(-32603, reason[kind], { status: 503 });
      else {
        notify('session/update', { sessionId: threadId, update: {
          sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Local ACP finished' },
        } });
        result({ stopReason: kind === 'canceled' ? 'cancelled' : 'end_turn' });
      }
    } else result({});
  }
}

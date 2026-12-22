import assert from 'node:assert/strict';
import { test } from 'node:test';
import { tmpdir } from 'node:os';
import { claudeAdapter, claudeArgs, isPreludeResult, readClaudeLine, resolveClaudeAlias, toolSearchHint } from '../src/plugins/adapter-claude/index.ts';
import { claudeModelSuggestions, parseClaudeInitModels } from '../src/plugins/adapter-claude/models.ts';

test('claude stream-json lines become instance events', () => {
  const state = {};
  const read = (line: unknown) => readClaudeLine(line, 't1', state);
  assert.deepEqual(read({ type: 'system', subtype: 'init', session_id: 's-1' }), [{ type: 'session', id: 's-1' }]);
  assert.deepEqual(read({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '好' } } }), [{ type: 'text', turn: 't1', delta: '好' }]);
  assert.deepEqual(read({ type: 'stream_event', event: { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'tu1', name: 'Bash' } } }),
    [{ type: 'tool', turn: 't1', id: 'tu1', phase: 'start', name: 'Bash', kind: 'execute' }]);
  read({ type: 'stream_event', event: { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"command":"ls' } } });
  read({ type: 'stream_event', event: { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: ' -a"}' } } });
  assert.deepEqual(read({ type: 'stream_event', event: { type: 'content_block_stop', index: 1 } }), [{ type: 'tool', turn: 't1', id: 'tu1', phase: 'start', name: 'Bash', input: 'ls -a', kind: 'execute' }]);
  assert.deepEqual(read({ type: 'assistant', message: { content: [{ type: 'text', text: '好' }] } }), [], 'text that was streamed is not repeated');
  assert.deepEqual(read({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: [{ type: 'text', text: 'a\nb' }] }] } }),
    [{ type: 'tool', turn: 't1', id: 'tu1', phase: 'end', output: 'a\nb' }]);
  const done = read({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 10, cache_read_input_tokens: 90, cache_creation_input_tokens: 20, output_tokens: 5 } });
  assert.deepEqual(done.at(-1), { type: 'turn_end', turn: 't1', outcome: 'completed' });
  assert.deepEqual(done[0], { type: 'usage', turn: 't1', usage: { inputTokens: 120, cachedReadTokens: 90, cachedWriteTokens: 20, outputTokens: 5 } });
  assert.deepEqual(read({ type: 'result', subtype: 'error_during_execution', is_error: true }).at(-1), { type: 'turn_end', turn: 't1', outcome: 'failed', error: 'error_during_execution' });
});

test('a success result that carries no answer is the one a resumed notification flushes', () => {
  const result = (extra: object = {}) => ({ type: 'result', subtype: 'success', ...extra });
  assert.equal(isPreludeResult(result({ result: '' })), true);
  assert.equal(isPreludeResult(result({ result: '   ' })), true, 'whitespace is not an answer');
  assert.equal(isPreludeResult(result({ usage: { input_tokens: 0, output_tokens: 0 } })), true);
  assert.equal(isPreludeResult(result({ result: 'Fixture reply' })), false, 'text is the answer');
  assert.equal(isPreludeResult(result({ result: '', is_error: true })), false);
  assert.equal(isPreludeResult({ type: 'result', subtype: 'error_during_execution', is_error: true }), false);
  assert.equal(isPreludeResult(result({ result: '', parent_tool_use_id: 'tool-call' })), false, 'a subagent result is not the turn');
  assert.equal(isPreludeResult({ type: 'assistant', message: { content: [] } }), false);
  assert.equal(isPreludeResult(null), false);
});

test('Claude ignores synthetic and subagent models and only uses unambiguous result models', () => {
  const state = () => ({});
  const main = state(), unknown = state();
  const assistant = (model: string, parent_tool_use_id: string | null = null) =>
    ({ type: 'assistant', parent_tool_use_id, message: { model, content: [] } });
  const result = (modelUsage: object) => ({ type: 'result', subtype: 'success', modelUsage });
  const models = (line: object, history = main) => readClaudeLine(line, 'test', history).filter((event) => event.type === 'model').map((event) => event.model);
  assert.deepEqual(models({ type: 'system', subtype: 'init', model: 'init' }), ['init']);
  assert.deepEqual(models({ type: 'stream_event', event: { type: 'message_start', message: { model: 'main' } } }), ['main']);
  assert.deepEqual(models(assistant('helper', 'tool-call')), []);
  assert.deepEqual(models(assistant('<synthetic>')), []);
  assert.deepEqual(models(result({ helper: {} })), []);
  const events = readClaudeLine(result({ main: { contextWindow: 200000, maxOutputTokens: 8000 },
    helper: { contextWindow: 1000000 } }), 'test', main);
  const usage = events.find((event) => event.type === 'usage')!.usage;
  assert.equal(usage.contextSize, 200000);
  assert.equal(usage.contextUsed, undefined);
  assert.deepEqual(models(assistant('<synthetic>'), unknown), []);
  assert.deepEqual(models(result({ '<synthetic>': {} }), unknown), []);
  assert.deepEqual(models(result({ real: {}, helper: {} }), unknown), []);
  assert.deepEqual(models(result({ real: {} }), unknown), ['real']);
});

test('Claude reports the original main message IDs across text blocks, native thinking and snapshots', () => {
  const state = {};
  const stream = (event: object, parent_tool_use_id: string | null = null) =>
    readClaudeLine({ type: 'stream_event', parent_tool_use_id, event }, 't1', state);
  const assistant = (id: string, content: object[], parent_tool_use_id: string | null = null) =>
    readClaudeLine({ type: 'assistant', parent_tool_use_id, message: { id, content } }, 't1', state);
  const text = (text: string) => ({ type: 'text', text });
  const boundary = (message: string) => ({ type: 'text', turn: 't1', message, delta: '' });
  assert.deepEqual(stream({ type: 'message_start', message: { id: 'message-main' } }), [boundary('message-main')]);
  assert.deepEqual(stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'First.' } }),
    [{ type: 'text', turn: 't1', message: 'message-main', delta: 'First.' }]);
  assert.deepEqual(assistant('message-main', [text('First.')]), []);
  const thinking = { type: 'thinking', thinking: 'Thinking' };
  const thinkingEvent = { type: 'thinking', turn: 't1', delta: 'Thinking' };
  assert.deepEqual(stream({ type: 'content_block_delta', index: 1, delta: { type: 'thinking_delta', thinking: 'Thinking' } }), [thinkingEvent]);
  assert.deepEqual(assistant('message-main', [thinking]), []);
  assert.deepEqual(stream({ type: 'message_start', message: { id: 'message-child' } }, 'tool-parent'), []);
  assert.deepEqual(stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Child text' } }, 'tool-parent'), []);
  assert.deepEqual(assistant('message-child', [text('Child text')], 'tool-parent'), []);
  assert.deepEqual(assistant('message-empty-child', [], 'tool-parent'), []);
  const tool = { type: 'tool_use', id: 'child-tool', name: 'Read', input: { file_path: 'fixture.txt' } };
  assert.deepEqual(assistant('message-child', [tool], 'tool-parent'),
    [{ type: 'tool', turn: 't1', id: 'child-tool', phase: 'start', name: 'Read', input: 'fixture.txt', kind: 'read' }]);
  assert.deepEqual(stream({ type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: 'NO_' } }),
    [{ type: 'text', turn: 't1', message: 'message-main', delta: 'NO_' }]);
  assert.deepEqual(assistant('message-main', [text('First.'), thinking, text('NO_REPLY')]),
    [{ type: 'text', turn: 't1', message: 'message-main', delta: 'REPLY' }]);
  assert.deepEqual(stream({ type: 'message_stop' }), []);
  assert.deepEqual(assistant('message-last', [text('NO_REPLY'), tool]), [
    boundary('message-last'),
    { type: 'text', turn: 't1', message: 'message-last', delta: 'NO_REPLY' },
    { type: 'tool', turn: 't1', id: 'child-tool', phase: 'start', name: 'Read', input: 'fixture.txt', kind: 'read', message: 'message-last' },
  ]);
  // A tool block can come before the words of the same top-level message; both carry that message's id.
  assert.deepEqual(assistant('message-tool-first', [tool, text('Checking.')]), [
    boundary('message-tool-first'),
    { type: 'tool', turn: 't1', id: 'child-tool', phase: 'start', name: 'Read', input: 'fixture.txt', kind: 'read', message: 'message-tool-first' },
    { type: 'text', turn: 't1', message: 'message-tool-first', delta: 'Checking.' },
  ]);
  assert.deepEqual(stream({ type: 'message_start', message: { id: 'message-empty', content: [] } }),
    [boundary('message-empty')]);
  assert.deepEqual(stream({ type: 'message_delta', delta: { stop_reason: 'end_turn' } }), []);
  assert.deepEqual(stream({ type: 'message_stop' }), []);
  assert.deepEqual(readClaudeLine({ type: 'result', subtype: 'success' }, 't1', state).at(-1),
    { type: 'turn_end', turn: 't1', outcome: 'completed' });
  assert.deepEqual(assistant('message-snapshot-only', []), [boundary('message-snapshot-only')]);
  assert.deepEqual(assistant('message-snapshot-only', []), []);
  assert.deepEqual(stream({ type: 'message_start', message: { id: 'message-empty-block' } }),
    [boundary('message-empty-block')]);
  assert.deepEqual(stream({ type: 'content_block_start', index: 0, content_block: text('') }), []);
  assert.deepEqual(assistant('message-empty-block', [text('')]), []);
  assert.deepEqual(readClaudeLine({ type: 'result', parent_tool_use_id: 'tool-parent', subtype: 'success' }, 't1', state), []);
  assert.deepEqual(readClaudeLine({ type: 'result', subtype: 'error_during_execution', is_error: true }, 't1', state).at(-1),
    { type: 'turn_end', turn: 't1', outcome: 'failed', error: 'error_during_execution' });
});

test('a Claude process is given the topic\'s referenced directories and the host\'s own MCP servers', () => {
  const dir = tmpdir();
  const args = claudeArgs({
    cwd: '/work', sessionId: 's-1', options: {}, dirs: [dir, '/no/such/dir', dir],
    mcpServers: [{ name: 'hostlet', url: 'http://127.0.0.1:4170/mcp/topics', headers: {} }, { name: 'plans', command: 'node', args: ['plans.js'] }, { name: 'memory', url: 'http://127.0.0.1:4170/mcp/memory' }, { name: 'github', url: 'https://example.test/mcp', external: true }],
  });
  assert.equal(args.filter((arg) => arg === '--add-dir').length, 1, 'an existing directory once; a missing one and a repeat are not passed');
  assert.equal(args[args.indexOf('--add-dir') + 1], dir);
  const allowed = args.slice(args.indexOf('--allowedTools') + 1, args.indexOf('--allowedTools') + 4).sort();
  assert.deepEqual(allowed, ['mcp__hostlet', 'mcp__memory', 'mcp__plans'], 'every server the host serves, under whatever name; one the owner added stays behind a permission prompt');
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'auto', 'nothing waits for an answer nobody can give');
  assert.equal(args[args.indexOf('--resume') + 1], 's-1', 'a continued session is started the same way');
  assert.equal(JSON.parse(args[args.indexOf('--mcp-config') + 1]).mcpServers.github.url, 'https://example.test/mcp');

  const gate = 'Bash(HOSTLET_REVIEW_TOKEN=* /repo/scripts/merge-loop.sh --apply *)';
  const owned = claudeArgs({ cwd: '/work', sessionId: '', options: { allowedCommands: [` ${gate} `, '', 7, '--dangerously-skip-permissions'] }, mcpServers: [{ name: 'hostlet', url: 'http://127.0.0.1:4170/mcp' }] });
  assert.deepEqual(owned.filter((arg) => arg.startsWith('--allowedTools=')), [`--allowedTools=${gate}`, '--allowedTools=--dangerously-skip-permissions'],
    'the owner\'s rules are attached to their option, trimmed, with their spaces and punctuation as written');
  assert.ok(!owned.includes('--settings'), 'the member\'s own settings are left alone');
  assert.ok(!owned.includes('--dangerously-skip-permissions'), 'a rule that looks like an option never becomes one');
  assert.deepEqual(owned.slice(owned.indexOf('--allowedTools') + 1, owned.indexOf('--allowedTools') + 2), ['mcp__hostlet']);
  const bare = claudeArgs({ cwd: '/work', sessionId: '', options: {}, mcpServers: [] });
  assert.ok(!bare.includes('--add-dir') && !bare.includes('--allowedTools') && !bare.includes('--resume') && !bare.includes('--settings'));
  assert.ok(!bare.includes('--system-prompt-snapshot'), 'without a host opening the CLI keeps its own prompt as recorded');
});

test('a resumed Claude session renders the opening of its turn where the CLI would keep the one recorded at its start', () => {
  const opening = (freshPrompt?: boolean, systemPrompt = 'opening') =>
    claudeArgs({ cwd: '/work', sessionId: 's-1', options: {}, mcpServers: [], systemPrompt, freshPrompt });
  const args = opening(true);
  assert.equal(args[args.indexOf('--system-prompt-snapshot') + 1], 'off');
  assert.equal(args[args.indexOf('--append-system-prompt') + 1], 'opening');
  assert.deepEqual(opening(false), opening(true).filter((arg, i, all) => arg !== '--system-prompt-snapshot' && all[i - 1] !== '--system-prompt-snapshot'),
    'an earlier CLI is started exactly as before');
  assert.ok(!opening(true, '').includes('--system-prompt-snapshot'), 'without a host opening the CLI keeps its own prompt');
});

test('the opening names the common tools of the mounted servers so a deferred session loads them first', () => {
  const hostlet = { name: 'hostlet', url: 'http://127.0.0.1:4170/mcp/hostlet', eager: ['ask_choice', 'host_api_info', 'host_apis', 'host_invoke', 'post_message', 'post_to_topic', 'topic_read'] };
  const plans = { name: 'plans', command: 'node', args: ['plans.js'], eager: ['plan_list', 'plan_note', 'plan_set', 'plan_start'] };
  assert.equal(toolSearchHint([hostlet, plans]),
    '常用工具（若尚未加载，调用前先用 ToolSearch 一次加载）：ToolSearch("select:mcp__hostlet__post_to_topic,mcp__hostlet__post_message,mcp__hostlet__message_get,mcp__hostlet__host_invoke,mcp__hostlet__topic_read,mcp__plans__plan_note,mcp__plans__plan_list,mcp__plans__plan_set,mcp__plans__plan_start")');
  assert.match(toolSearchHint([plans]), /^常用工具.*mcp__plans__plan_list/);
  assert.ok(!toolSearchHint([plans]).includes('mcp__hostlet__'));
  assert.equal(toolSearchHint([]), '', 'nothing is asked of a turn that mounts none of them');
  assert.equal(toolSearchHint([{ name: 'github', url: 'https://example.test/mcp', external: true }]), '');

  const noHostApi = toolSearchHint([{ ...hostlet, eager: hostlet.eager.filter((tool) => !tool.startsWith('host_')) }]);
  assert.ok(!noHostApi.includes('host_invoke'), 'a topic without the host API is not asked to load host_invoke');
  assert.ok(noHostApi.includes('mcp__hostlet__topic_read') && noHostApi.includes('mcp__hostlet__message_get'));
  assert.equal(toolSearchHint([{ name: 'hostlet', url: 'http://127.0.0.1:4170/mcp/hostlet' }]),
    '常用工具（若尚未加载，调用前先用 ToolSearch 一次加载）：ToolSearch("select:mcp__hostlet__message_get")',
    'a server naming none of its eager tools offers only the ones it never lists');
  assert.ok(!toolSearchHint([{ ...plans, eager: ['plan_list'] }]).includes('plan_note'));
  assert.match(toolSearchHint([{ ...plans, eager: true }]), /plan_note,mcp__plans__plan_list,mcp__plans__plan_set,mcp__plans__plan_start/, 'a wholly eager group is taken at its mount');

  const args = claudeArgs({
    cwd: '/work', sessionId: 's-1', options: {}, systemPrompt: 'opening', freshPrompt: true,
    mcpServers: [hostlet],
  });
  const appended = args[args.indexOf('--append-system-prompt') + 1];
  assert.ok(appended.startsWith('opening\n\n常用工具'), 'the session still gets the host opening, then the tool line');
  assert.ok(appended.includes('select:mcp__hostlet__post_to_topic'));
  assert.equal(args[args.indexOf('--system-prompt-snapshot') + 1], 'off', 'the appended opening is rendered, not kept from an old snapshot');

  const hintedOnly = claudeArgs({
    cwd: '/work', sessionId: 's-1', options: {}, systemPrompt: '', freshPrompt: true,
    mcpServers: [hostlet],
  });
  assert.equal(hintedOnly[hintedOnly.indexOf('--system-prompt-snapshot') + 1], 'off',
    'the tool line alone is an opening, so the switch still follows it');
  assert.ok(hintedOnly[hintedOnly.indexOf('--append-system-prompt') + 1].startsWith('常用工具'));
});

test('Claude failures carry their error text only, with no class or retry time', () => {
  const state = {};
  assert.deepEqual(readClaudeLine({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1_796_466_600 } }, 't1', state), []);
  readClaudeLine({ type: 'assistant', parent_tool_use_id: null, error: 'rate_limit', message: { content: [] } }, 't1', state);
  const rejected = readClaudeLine({ type: 'result', subtype: 'error_during_execution', is_error: true, error: 'rate_limit', result: 'quota exhausted' }, 't1', state).at(-1);
  assert.deepEqual(rejected, { type: 'turn_end', turn: 't1', outcome: 'failed', error: 'quota exhausted' });
  const timeout = readClaudeLine({ type: 'result', subtype: 'error_during_execution', is_error: true, terminal_reason: 'api_error', api_error_status: null, result: 'Request timed out' }, 't1', {}).at(-1);
  assert.deepEqual(timeout, { type: 'turn_end', turn: 't1', outcome: 'failed', error: 'Request timed out' });
});

test('a member\'s effort is passed to the CLI only when it is set, after the model and before the permission mode', async () => {
  const base = { cwd: '/work', sessionId: 's-1', mcpServers: [] };
  const effort = (options: Record<string, unknown>) => {
    const args = claudeArgs({ ...base, options });
    const at = args.indexOf('--effort');
    return at < 0 ? undefined : args[at + 1];
  };
  assert.equal(effort({}), undefined, 'unset leaves the CLI on its own default');
  assert.equal(effort({ effort: '' }), undefined);
  assert.equal(effort({ effort: 'xhigh' }), 'xhigh');
  assert.equal(effort({ effort: 'max' }), 'max');
  assert.equal(effort({ effort: 'turbo' }), undefined, 'a level the CLI does not take is not passed');
  assert.ok(claudeArgs({ ...base, options: { effort: 'high' } }).includes('--resume'), 'a changed effort still resumes the session');

  const fields = await claudeAdapter.options!(false, undefined, { PATH: '', Path: '' });
  const keys = fields.map((field) => field.key);
  assert.ok(keys.indexOf('contextWindow') < keys.indexOf('effort') && keys.indexOf('effort') < keys.indexOf('permissionMode'), keys.join(','));
  const field = fields.find((one) => one.key === 'effort')!;
  assert.equal(field.default, '');
  assert.deepEqual(field.options!.map((one) => one.value), ['', 'low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(field.label, { default: '思考强度', translations: { zh: '思考强度', en: 'Effort' } });
  assert.ok(field.options!.slice(1).every((one) => one.label === one.value), 'the levels themselves stay as the CLI spells them');
});

test('resolveClaudeAlias resolves family aliases, context suffixes and undated IDs without masking mismatches', () => {
  assert.equal(resolveClaudeAlias('sonnet', 'claude-sonnet-5-6'), 'claude-sonnet-5-6');
  assert.equal(resolveClaudeAlias('opus', 'claude-opus-5-6'), 'claude-opus-5-6');
  assert.equal(resolveClaudeAlias('haiku', 'claude-haiku-5-5'), 'claude-haiku-5-5');
  assert.equal(resolveClaudeAlias('fable', 'claude-fable-5-2'), 'claude-fable-5-2');
  assert.equal(resolveClaudeAlias('nova', 'claude-nova-6-0'), 'claude-nova-6-0');
  assert.equal(resolveClaudeAlias('claude-fable-5-2[1m]', 'claude-fable-5-2'), 'claude-fable-5-2');
  assert.equal(resolveClaudeAlias('sonnet[1m]', 'claude-sonnet-5-6'), 'claude-sonnet-5-6');
  assert.equal(resolveClaudeAlias('fable[1m]', 'claude-fable-5-2'), 'claude-fable-5-2');
  assert.equal(resolveClaudeAlias('CLAUDE-OPUS-5-6', 'claude-opus-5-6'), 'claude-opus-5-6');
  assert.equal(resolveClaudeAlias('claude-opus-5-6', 'claude-opus-5-6'), undefined, 'exact match needs no override');
  assert.equal(resolveClaudeAlias('default', 'claude-sonnet-5-6'), 'claude-sonnet-5-6');
  assert.equal(resolveClaudeAlias('sonnet', 'claude-3-5-sonnet-20241022'), 'claude-3-5-sonnet-20241022');
  assert.equal(resolveClaudeAlias('opus', 'claude-3-opus-20240229'), 'claude-3-opus-20240229');
  assert.equal(resolveClaudeAlias('claude-haiku-4-5', 'claude-haiku-4-5-20251001'), 'claude-haiku-4-5-20251001');

  assert.equal(resolveClaudeAlias('opus', 'claude-sonnet-5-6'), undefined);
  assert.equal(resolveClaudeAlias('fable', 'claude-sonnet-5-6'), undefined);
  assert.equal(resolveClaudeAlias('claude-fable-5-2[1m]', 'claude-sonnet-5-6'), undefined);
  assert.equal(resolveClaudeAlias('claude-opus-4-6', 'claude-opus-5-6'), undefined);
  assert.equal(resolveClaudeAlias('latest', 'claude-3-5-sonnet-latest'), undefined);
  assert.equal(resolveClaudeAlias('explicit-loses-to-report', 'claude-main'), undefined);
  assert.equal(resolveClaudeAlias('fable', '<synthetic>'), undefined);
  assert.equal(resolveClaudeAlias('', 'claude-sonnet-5-6'), undefined);
});

test('parseClaudeInitModels and claudeModelSuggestions map live CLI models and effort levels cleanly', () => {
  assert.deepEqual(parseClaudeInitModels({ type: 'system', subtype: 'init' }, 'req_1'), { status: 'ignore' });
  assert.deepEqual(parseClaudeInitModels({ type: 'control_response', response: { subtype: 'success', request_id: 'other', response: { models: [] } } }, 'req_1'), { status: 'ignore' });
  assert.deepEqual(parseClaudeInitModels({ type: 'control_response', response: { subtype: 'error', request_id: 'req_1' } }, 'req_1'), { status: 'error' });
  assert.deepEqual(parseClaudeInitModels({ type: 'control_response', response: { subtype: 'success', request_id: 'req_1', response: { models: [] } } }, 'req_1'), { status: 'error' });
  assert.deepEqual(parseClaudeInitModels({ type: 'result', is_error: true, result: 'unsupported' }, 'req_1'), { status: 'error' });

  const parsed = parseClaudeInitModels({
    type: 'control_response',
    response: {
      subtype: 'success',
      request_id: 'req_1',
      response: {
        models: [
          {
            value: 'default', resolvedModel: 'claude-sonnet-5-6', displayName: 'Default (recommended)',
            description: 'Sonnet 5.6 · Most efficient for simpler tasks',
            supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
          },
          {
            value: 'sonnet', resolvedModel: 'claude-sonnet-5-6', displayName: 'Sonnet',
            description: 'Sonnet 5.6 · Most efficient for simpler tasks',
            supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
          },
          {
            value: 'sonnet', resolvedModel: 'claude-sonnet-5-6', displayName: 'Duplicate Sonnet',
          },
          {
            value: 'claude-fable-5-2[1m]', resolvedModel: 'claude-fable-5-2', displayName: 'Fable',
            description: 'Fable 5.2 · Most capable · $8/$40 per Mtok',
            supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'ultra'],
          },
          {
            value: 'haiku', resolvedModel: 'claude-haiku-5-5', displayName: 'Haiku',
            description: 'Haiku 5.5 · Fastest',
            supportsEffort: false,
          },
        ],
      },
    },
  }, 'req_1');
  assert.equal(parsed.status, 'ok');
  const suggestions = claudeModelSuggestions(parsed.models, ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(suggestions, [
    {
      value: '',
      label: {
        default: '跟随 Claude Code 的默认（Sonnet 5.6）',
        translations: { zh: '跟随 Claude Code 的默认（Sonnet 5.6）', en: "Follow Claude Code's default (Sonnet 5.6)" },
      },
      hint: 'Sonnet 5.6 · Most efficient for simpler tasks',
      fill: { contextWindow: '' },
      allowedValues: { effort: ['', 'low', 'medium', 'high', 'xhigh', 'max'] },
    },
    {
      value: 'sonnet',
      label: 'Sonnet 5.6 · claude-sonnet-5-6',
      hint: 'Sonnet 5.6 · Most efficient for simpler tasks',
      fill: { contextWindow: '' },
      allowedValues: { effort: ['', 'low', 'medium', 'high', 'xhigh', 'max'] },
    },
    {
      value: 'claude-fable-5-2[1m]',
      label: 'Fable 5.2',
      hint: 'Fable 5.2 · Most capable · $8/$40 per Mtok',
      fill: { contextWindow: '' },
      allowedValues: { effort: ['', 'low', 'medium', 'high'] },
    },
    {
      value: 'haiku',
      label: 'Haiku 5.5 · claude-haiku-5-5',
      hint: 'Haiku 5.5 · Fastest',
      fill: { contextWindow: '' },
      allowedValues: { effort: [''] },
    },
  ]);

  const unauth = claudeModelSuggestions([
    { value: 'default', resolvedModel: 'claude-opus-5-6', displayName: 'Default (recommended)', description: 'Use the default model (currently Opus 5.6) · $4/$20 per Mtok' },
    { value: 'opus', resolvedModel: 'claude-opus-5-6', displayName: 'Opus', description: 'Opus 5.6 · Complex work' },
    { value: 'fable', resolvedModel: 'claude-fable-5-2', displayName: 'Fable', description: 'Fable is our strongest model' },
  ], ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(unauth[0]?.label, {
    default: '跟随 Claude Code 的默认（Opus 5.6）',
    translations: { zh: '跟随 Claude Code 的默认（Opus 5.6）', en: "Follow Claude Code's default (Opus 5.6)" },
  });
  assert.equal(unauth[2]?.label, 'Fable · claude-fable-5-2', 'sentence descriptions without middle dot do not replace displayName');
});

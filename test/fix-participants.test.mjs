import test from 'node:test';
import assert from 'node:assert/strict';
import { codexSession, claudeSession, codexArgs, claudeArgs, codexAccount, claudeAccount, validateAnswer } from '../src/fix/protocol.mjs';
import { participantEnv, participate } from '../src/fix/participants.mjs';

test('participants have no credential routes, inherited integrations or tools', async () => {
  const env = participantEnv({ PATH: 'expected', CODEX_HOME: 'x', ANTHROPIC_API_KEY: 'x', CLAUDE_CONFIG_DIR: 'x',
    OPENAI_BASE_URL: 'x', OPENAI_API_KEY: 'x', AWS_BEARER_TOKEN_BEDROCK: 'x', HTTPS_PROXY: 'x', CLAUDE_CODE_OAUTH_TOKEN: 'x' });
  assert.ok(!Object.values(env).includes('x'));
  assert.equal(env.PATH, 'expected');
  const codex = codexArgs(), claude = claudeArgs('fable');
  assert.equal(codex[codex.indexOf('--forced-login-method') + 1], 'chatgpt');
  assert.ok(codex.includes('mcp_servers={}') && codex.includes('web_search="disabled"'));
  for (const flag of ['--restricted', '--strict-mcp-config', '--no-session-persistence', '--disable-slash-commands'])
    assert.ok(claude.includes(flag));
  for (const flag of ['--setting-sources', '--tools']) assert.equal(claude[claude.indexOf(flag) + 1], '');
  await assert.rejects(participate({ lane: 'claude', prompt: 'work', stepDir: 'x' }), /preflight/);
});

const rateLimits = { planType: 'prolite', credits: { hasCredits: false, unlimited: false, balance: '0' },
  primary: { usedPercent: 15, windowDurationMins: 10080 }, spendControlReached: false };
test('an available percentage alone cannot establish subscription-only execution', () => {
  const response = { ordinaryUsageAllowed: true, rateLimits };
  assert.equal(codexAccount(response).plan, 'prolite');
  for (const ordinaryUsageAllowed of [false, undefined, null])
    assert.throws(() => codexAccount({ ...response, ordinaryUsageAllowed }));
  for (const change of [{ planType: 'business' }, { primary: { usedPercent: 100 } }, { spendControlReached: null },
    { credits: null }, { credits: { ...rateLimits.credits, balance: '5' } }])
    assert.throws(() => codexAccount({ ...response, rateLimits: { ...rateLimits, ...change } }));
  const auth = { loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', subscriptionType: 'max' };
  const limits = ['session', 'weekly_all', 'weekly_scoped'].map(kind => ({
    kind, percent: 50, is_active: kind === 'session', resets_at: '2026-12-24T18:20:00Z', scope: { model: { display_name: 'Fable' } },
  }));
  const cfg = {
    oauthAccount: { accountUuid: 'one', billingType: 'stripe_subscription', hasExtraUsageEnabled: false },
    cachedUsageUtilization: { accountUuid: 'one', fetchedAtMs: 400,
      utilization: { limits, spend: { enabled: false }, extra_usage: { is_enabled: false } } },
  };
  assert.equal(claudeAccount(auth, cfg, 500).plan, 'max');
  assert.throws(() => claudeAccount(auth, cfg, 400 + 900000));
  assert.throws(() => claudeAccount(auth, cfg, 86400000));
  assert.throws(() => claudeAccount({ ...auth, authMethod: 'api' }, cfg, 500));
  for (const change of [{ accountUuid: 'two' }, { hasExtraUsageEnabled: true }])
    assert.throws(() => claudeAccount(auth, { ...cfg, oauthAccount: { ...cfg.oauthAccount, ...change } }, 500));
  cfg.cachedUsageUtilization.utilization.spend.enabled = true;
  assert.throws(() => claudeAccount(auth, cfg, 500));
});

const model = 'test-model';
const usage = { input: 70, cachedInput: 50, output: 20, reasoning: 9 };
const message = { id: 'm', type: 'agentMessage', phase: 'final_answer', text: 'answer' };
function codex() {
  return [
    { id: 1, result: {} },
    { id: 2, result: { ordinaryUsageAllowed: true, rateLimits } },
    { id: 3, result: { model, reasoningEffort: 'high', modelProvider: 'openai', isolatedDynamicTools: true,
      thread: { ephemeral: true, id: 's', turns: [] }, sandbox: { type: 'readOnly' }, instructionSources: [] } },
    { id: 4, result: { turn: { id: 't' } } },
    { method: 'turn/started', params: { turn: { id: 't' } } },
    { method: 'item/started', params: { item: message, turnId: 't' } },
    { method: 'item/agentMessage/delta', params: { itemId: 'm', delta: 'answer' } },
    { method: 'item/completed', params: { item: message, turnId: 't' } },
    { method: 'thread/tokenUsage/updated', params: { tokenUsage: { total: {
      inputTokens: 70, cachedInputTokens: 50, outputTokens: 20, reasoningOutputTokens: 9,
    } } } },
    { method: 'turn/completed', params: { turn: { id: 't', status: 'completed' } } },
  ];
}
function claude() {
  return [
    { type: 'control_response', response: { subtype: 'success', request_id: '0', response: {
      claude_code_version: '2', current_permission_mode: 'dontAsk', commands: [], models: [{ value: model }] } } },
    { type: 'control_response', response: { subtype: 'success', request_id: '1', response: { mcpServers: [] } } },
    { type: 'system', subtype: 'init', tools: [], model, mcp_servers: [], session_id: 's', apiKeySource: 'none' },
    { type: 'rate_limit_event', rate_limit_info: { status: 'allowed' } },
    { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg', model, content: [] } } },
    { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
    { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'answer' } } },
    { type: 'assistant', message: { id: 'msg', model, content: [{ type: 'text', text: 'answer' }] } },
    { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
    { type: 'stream_event', event: { type: 'message_delta', delta: { stop_reason: 'end_turn' } } },
    { type: 'stream_event', event: { type: 'message_stop' } },
    { type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', permission_denials: [],
      usage: { input_tokens: 12, cache_read_input_tokens: 50, cache_creation_input_tokens: 8, output_tokens: 20,
        output_tokens_details: { thinking_tokens: 9 } }, result: 'answer', modelUsage: { [model]: {} } },
  ];
}

async function replay(session, events, sent = [], prompt = 'input') {
  const receipt = { model, version: '2' };
  const answer = await session({ receipt, prompt, send: e => sent.push(e), next: () => {
    assert.ok(events.length, 'unexpected EOF');
    return events.shift();
  } });
  if (prompt) {
    validateAnswer(answer, receipt.usage);
    assert.equal(answer, 'answer');
    assert.equal(receipt.session, 's');
    assert.deepEqual(receipt.usage, session === codexSession ? usage : { ...usage, cacheWrite: 8 });
  }
}
test('workspace routing can confirm the subscribed plan but cannot switch it', async () => {
  const events = patch => {
    const stream = codex();
    stream.splice(5, 0, { method: 'account/updated', params: {
      authMode: 'chatgpt', planType: 'prolite', reason: 'workspaceRoutingReady', ...patch,
    } });
    return stream;
  };
  await replay(codexSession, events({}));
  for (const patch of [{ authMode: 'apikey' }, { reason: 'login' }, { planType: 'other' }])
    await assert.rejects(replay(codexSession, events(patch)), /account changed/);
});
test('preflight withholds the prompt and requires tool isolation', async () => {
  const sent = [];
  await replay(codexSession, codex(), sent, null);
  await replay(claudeSession, claude(), sent, null);
  assert.ok(sent.every(x => x.method !== 'turn/start' && x.type !== 'user'));
  const thread = sent.find(x => x.method === 'thread/start').params;
  assert.ok(thread.isolatedDynamicTools && thread.ephemeral && !thread.allowProviderModelFallback);
  assert.deepEqual(thread.dynamicTools, []);
  assert.deepEqual(thread.environments, []);
  const a = codex(), b = claude();
  a[2].result.isolatedDynamicTools = false;
  b[1].response.response.mcpServers = [{ status: 'connected' }];
  await assert.rejects(replay(codexSession, a, sent));
  await assert.rejects(replay(claudeSession, b, sent));
  assert.ok(sent.every(x => x.method !== 'turn/start' && x.type !== 'user'));
});

test('Codex rejects tool requests, invalid accounting, retries and partial answers', async () => {
  await replay(codexSession, codex());
  for (const event of [{ method: 'item/tool/call', id: 99 }, { method: 'error' },
    { method: 'remoteControl/status/changed', params: { status: 'connected' } },
    { method: 'process/outputDelta' }, { method: 'unexpected-action' },
    { method: 'item/agentMessage/delta', params: { turnId: 'unexpected', itemId: 'm', delta: '' } },
    { method: 'item/started', params: { turnId: 't', item: { type: 'commandExecution' } } },
    { method: 'account/rateLimits/updated', params: { rateLimits: { credits: { hasCredits: true } } } }]) {
    const events = codex();
    events.splice(6, 0, event);
    await assert.rejects(replay(codexSession, events));
  }
  for (const missing of [4, 5, 6, 7, 8, 9]) await assert.rejects(replay(codexSession, codex().filter((_, i) => i !== missing)));
});

test('Codex checks turn snapshots independently of item notifications', async () => {
  const stream = codex();
  stream[3].result.turn.items = [];
  stream[4].params.turn.items = [];
  stream.at(-1).params.turn.items = [message];
  const reasoning = { id: 'r', type: 'reasoning' };
  stream.splice(5, 0, ...['item/started', 'item/completed'].map(method =>
    ({ method, params: { turnId: 't', item: reasoning } })));
  await replay(codexSession, stream);
  for (const type of ['commandExecution', 'webSearch', 'mcpToolCall', 'collabAgentToolCall', 'fileChange']) {
    for (const position of [3, 4, -1]) {
      const events = codex();
      const frame = events.at(position);
      (frame.result ?? frame.params).turn.items = [{ type, id: 'unreported' }];
      await assert.rejects(replay(codexSession, events), /action in turn snapshot/);
    }
  }
  for (const items of [null, {}, [{ ...message, text: 'different' }], [{ type: 'reasoning', id: 'unreported' }]]) {
    const events = codex();
    events.at(-1).params.turn.items = items;
    await assert.rejects(replay(codexSession, events));
  }
  const interrupted = codex();
  interrupted.splice(5, 0, { method: 'item/started', params: { turnId: 't', item: reasoning } });
  await assert.rejects(replay(codexSession, interrupted));
});

test('Claude rejects denied attempts, server tools, billing changes and malformed reports even with exit zero', async () => {
  await replay(claudeSession, claude());
  for (const event of [{ type: 'system', subtype: 'api_retry' }, { type: 'system', subtype: 'permission_denied' },
    { type: 'assistant', message: { id: 'msg', model, content: [{ type: 'tool_use' }] } },
    { type: 'stream_event', event: { content_block: { type: 'tool_use' } } },
    { type: 'stream_event', event: { delta: { type: 'input_json_delta' } } },
    { type: 'rate_limit_event', rate_limit_info: { status: 'allowed', isUsingCredits: true } }]) {
    const events = claude();
    events.splice(5, 0, event);
    await assert.rejects(replay(claudeSession, events));
  }
  for (const change of [{ permission_denials: [{}] }, { result: 'other' }, { modelUsage: { fallback: {} } },
    { modelUsage: { [model]: { webSearchRequests: 1 } } },
    { usage: { ...claude().at(-1).usage, fallback_credit: true } },
    { usage: { ...claude().at(-1).usage, server_tool_use: { web_search_requests: 1 } } }]) {
    const events = claude();
    Object.assign(events.at(-1), change);
    await assert.rejects(replay(claudeSession, events));
  }
  for (const missing of [2, 4, 5, 6, 7, 8, 9, 10, 11])
    await assert.rejects(replay(claudeSession, claude().filter((_, i) => i !== missing)));
});

test('Claude checks embedded content, block order and text against the stream', async () => {
  const valid = claude();
  for (const i of [5, 6, 8]) valid[i].event.index = 1;
  valid.splice(5, 0,
    { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking' } } },
    { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta' } } },
    { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta' } } },
    { type: 'assistant', message: { id: 'msg', model, content: [{ type: 'thinking' }] } },
    { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } });
  await replay(claudeSession, valid);
  for (const change of [
    s => { s[4].event.message.content = [{ type: 'server_tool_use' }]; },
    s => { s[4].event.message.usage = { server_tool_use: { web_fetch_requests: 1 } }; },
    s => { s[5].event.content_block = { type: 'tool_use' }; },
    s => { s[6].event.delta.type = 'input_json_delta'; },
    s => { s[6].event.delta.type = 'unrecognized_delta'; },
    s => { s[6].event.delta.text = 'different'; },
    s => { s[7].message.id = 'another'; },
    s => { s[8].event.index = 1; },
    s => { s[10].event.content_block = { type: 'tool_use' }; },
    s => { s.splice(7, 0, { type: 'stream_event', event: { type: 'unknown_action' } }); },
  ]) {
    const stream = claude();
    change(stream);
    await assert.rejects(replay(claudeSession, stream));
  }
});

// A pool is one account's allowance: a lane, or several lanes that share a subscription.
// Reservations are checked before a step is dispatched, for host steps too.

const LIMIT_MESSAGE = /usage limit|limit reached|hit your (?:\w+ )?limit|rate[- ]limit|quota (?:exceeded|exhausted)|out of (?:usage|credits)|try again (?:at|after|in) /i;

export const isUsageLimit = (text) => LIMIT_MESSAGE.test(String(text ?? ''));

export const poolName = (profile, wanted) => profile.lanes?.[wanted]?.pool ?? wanted;

export function poolState(run, name) {
  run.pools ??= {};
  run.pools[name] ??= { agentsStarted: 0, usedMs: 0, tokens: { input: 0, cachedInput: 0, output: 0, host: 0 } };
  return run.pools[name];
}

export const tokenTotal = (tokens) => tokens.input + tokens.output + tokens.host;

export function addUsage(state, usage, durationMs = 0) {
  state.usedMs += durationMs || 0;
  if (!usage) return;
  if (usage.input === undefined && usage.total !== undefined) state.tokens.host += usage.total;
  else {
    state.tokens.input += usage.input ?? 0;
    state.tokens.cachedInput += usage.cachedInput ?? 0;
    state.tokens.output += usage.output ?? 0;
  }
}

// Returns the reason a step may not start in this pool, or null.
export function poolBlock({ state, cap = {}, name, reservedMs = 0, wantMs = 0 }) {
  if (state.limit) return { limited: true, reason: `pool ${name} reported a usage limit: ${state.limit.message}` };
  if (cap.maxAgents !== undefined && state.agentsStarted >= cap.maxAgents) return { reason: `pool ${name} agent limit ${cap.maxAgents} reached` };
  if (cap.maxMinutes !== undefined && state.usedMs + reservedMs + wantMs > cap.maxMinutes * 60000) {
    return { reason: `pool ${name} time limit ${cap.maxMinutes} minutes would be exceeded` };
  }
  if (cap.maxTokens !== undefined && tokenTotal(state.tokens) >= cap.maxTokens) return { reason: `pool ${name} token limit ${cap.maxTokens} reached` };
  return null;
}

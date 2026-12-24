// A pool is one account's allowance: a lane, or several lanes that share a subscription.
// Reservations are checked before a step is dispatched, for host steps too.

// Fallback for command lines that supply only prose. An execution deadline
// ("5-hour limit on execution time") is not an account reset.
const LIMIT_MESSAGE = /\b(?:usage limit|rate[- ]limit(?:ed)?|quota (?:exceeded|exhausted)|out of (?:usage|credits)|exceeded your current quota|429 Too Many Requests|reached your usage cap)\b/i;
const WINDOW = /\bhit your (?:(?:\d+-hour|session|weekly|monthly|opus|sonnet|fable|haiku) )?limit(?=\s*(?:$|[.|·!]|,?\s*(?:resets?|try again)\b))/i;

export const isUsageLimit = (text) => LIMIT_MESSAGE.test(text) || WINDOW.test(text);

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

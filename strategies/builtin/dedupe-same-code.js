// bridge/strategies/builtin/dedupe-same-code.js
//
// Stateful strategy: ask at most `maxPerTurn` times per card code per turn.
// Repeated free-timing windows of the same card (a classic call-count sink) are
// filtered after the first ask.
//
// Disabled by default in strategies/config.json because it can hide a decision
// the LLM might want; enable it once you trust the pattern.
export const meta = {
  id: 'dedupe-same-code',
  name: 'Ask once per card code per turn',
  description: 'After the first prompt for a card code in a turn, later windows offering only already-seen codes are filtered.',
  promptTypes: ['chain'],
  defaultEnabled: false,
};

export function evaluate(ctx) {
  const maxPerTurn = Number(ctx.config.maxPerTurn ?? 1);
  if (!(maxPerTurn > 0)) return { ask: true, reason: 'maxPerTurn<=0 (disabled)' };
  const codes = ctx.candidates.map((c) => c.code).filter((c) => c);
  if (!codes.length) return { ask: true, reason: 'no candidates' };

  const turn = ctx.now.turn;
  let state = ctx.memory.get('state');
  if (!state || state.turn !== turn) {
    state = { turn, counts: {} };
    ctx.memory.set('state', state);
  }
  const seenAll = codes.every((code) => (state.counts[code] || 0) >= maxPerTurn);
  if (seenAll) {
    return { ask: false, reason: `all codes already asked ${maxPerTurn}x this turn` };
  }
  for (const code of codes) state.counts[code] = (state.counts[code] || 0) + 1;
  return { ask: true, reason: 'first asks for this code this turn' };
}

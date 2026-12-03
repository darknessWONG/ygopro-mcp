// bridge/strategies/selftest/filter-spell.js
// Toy strategy used by strategies/self-test.mjs: filter only "opponent spell/trap
// effect" chain windows, abstain everywhere else.
export const meta = {
  id: 'selftest-filter-spell',
  name: 'selftest: filter spell/trap windows',
  promptTypes: ['chain'],
  defaultEnabled: true,
};

export function evaluate(ctx) {
  const top = ctx.chain.chainingTo;
  if (top && top.loc === 8) return { ask: false, reason: 'opponent spell/trap effect window' };
  return null; // abstain
}

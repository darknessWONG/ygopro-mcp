// bridge/strategies/selftest/ask-monster.js
// Toy strategy used by strategies/self-test.mjs: surface only "opponent monster
// effect" chain windows, abstain everywhere else.
export const meta = {
  id: 'selftest-ask-monster',
  name: 'selftest: surface monster-effect windows',
  promptTypes: ['chain'],
  defaultEnabled: true,
};

export function evaluate(ctx) {
  const top = ctx.chain.chainingTo;
  if (top && top.loc === 4 && top.isMine === false) return { ask: true, reason: 'opponent monster effect' };
  return null; // abstain
}

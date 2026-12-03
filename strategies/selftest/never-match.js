// bridge/strategies/selftest/never-match.js
// Toy strategy used by strategies/self-test.mjs: meta.match() says "not my
// window", so evaluate() must never run and the engine must record an abstain.
export const meta = {
  id: 'selftest-never-match',
  name: 'selftest: meta.match abstains',
  promptTypes: ['chain'],
  defaultEnabled: true,
  match() { return false; },
};

export function evaluate() {
  throw new Error('evaluate() must not run when meta.match() returned false');
}

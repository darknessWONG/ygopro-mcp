// bridge/strategies/selftest-error/garbage.js
// Toy strategy used by strategies/self-test.mjs: returns an unsupported value,
// which the engine must treat as an error and fail safe (surface).
export const meta = {
  id: 'selftest-garbage',
  name: 'selftest: invalid return value',
  promptTypes: ['chain'],
  defaultEnabled: true,
};

export function evaluate() {
  return 'maybe'; // not true/false/null/{ask} -> error, fail safe
}

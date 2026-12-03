// bridge/strategies/self-test.mjs - engine composition tests (run in CI/review).
//
//   node bridge/strategies/self-test.mjs
//
// Verifies tri-state composition:
//   - a strategy that abstains (null / undefined / {ask:null} / meta.match=false)
//     does not veto another strategy's false;
//   - true from any strategy surfaces;
//   - all-abstain windows fall back to "surface" (fail-safe);
//   - an invalid return value fails safe (surface) and is logged as an error.
import assert from 'node:assert/strict';
import { decide } from './engine.mjs';

const STATE = {
  turn: 3, phase: 4, phaseName: 'MAIN1', turnPlayerLocal: 1, mySeat: 0,
  lp: [8000, 8000], counts: { hand: [3, 5], grave: [1, 2], deck: [33, 34] },
  monsters: [[], []], spells: [[], []], started: true,
};

const cfg = {
  mode: 'active',
  autoAnswer: 'decline',
  filterablePromptTypes: ['chain'],
  defaultAskWhenUncovered: true,
  failSafeOnStrategyError: true,
  strategyTimeoutMs: 50,
  strategies: {},
};

const chainPrompt = (top) => ({
  seq: 10, curMsg: 16, awaiting: true, chainDepth: top ? 1 : 0, chainForced: false,
  chainStack: top ? [top] : [],
  activatableCards: [{ code: 12998875, name: '效果遮蒙者', ctrl: 0, isMine: true, loc: 2, seq: 0 }],
  recentEvents: [], hint: '',
});

const monsterTop = { link: 1, code: 73652465, name: '黑羽-琉风之翼', ctrl: 1, loc: 4, isMine: false, summary: '对手[黑羽-琉风之翼]' };
const spellTop = { link: 1, code: 91351370, name: '黑旋风', ctrl: 1, loc: 8, isMine: false, summary: '对手[黑旋风]' };

let pass = 0, fail = 0;
async function caseRun(name, fn) {
  try { await fn(); pass++; console.log(`PASS ${name}`); }
  catch (e) { fail++; console.log(`FAIL ${name}: ${e.message}`); }
}

await caseRun('monster window: ask-monster=true, filter-spell=abstain -> surface', async () => {
  const d = await decide({ prompt: chainPrompt(monsterTop), state: STATE, config: cfg, memory: {}, dirs: ['selftest'] });
  assert.equal(d.ask, true, `ask=${d.ask} reason=${d.reason}`);
  const by = Object.fromEntries(d.results.map((r) => [r.id, r.result]));
  assert.equal(by['selftest-ask-monster'], true);
  assert.equal(by['selftest-filter-spell'], 'abstain');
});

await caseRun('spell window: filter-spell=false, ask-monster=abstain -> filter (no veto)', async () => {
  const d = await decide({ prompt: chainPrompt(spellTop), state: STATE, config: cfg, memory: {}, dirs: ['selftest'] });
  assert.equal(d.ask, false, `ask=${d.ask} reason=${d.reason}`);
  const by = Object.fromEntries(d.results.map((r) => [r.id, r.result]));
  assert.equal(by['selftest-filter-spell'], false);
  assert.equal(by['selftest-ask-monster'], 'abstain');
});

await caseRun('priority window: all abstain -> surface (fail-safe)', async () => {
  const d = await decide({ prompt: chainPrompt(null), state: STATE, config: cfg, memory: {}, dirs: ['selftest'] });
  assert.equal(d.ask, true, `ask=${d.ask} reason=${d.reason}`);
  assert.match(d.reason, /abstained|no strategy/i);
});

await caseRun('meta.match=false abstains without running evaluate()', async () => {
  const d = await decide({ prompt: chainPrompt(monsterTop), state: STATE, config: cfg, memory: {}, dirs: ['selftest'] });
  const nm = d.results.find((r) => r.id === 'selftest-never-match');
  assert.ok(nm, 'never-match strategy missing from results');
  assert.equal(nm.result, 'abstain');
});

await caseRun('invalid return value -> error + fail-safe surface', async () => {
  const d = await decide({ prompt: chainPrompt(spellTop), state: STATE, config: cfg, memory: {}, dirs: ['selftest-error'] });
  assert.equal(d.ask, true, `ask=${d.ask}`);
  assert.equal(d.results[0].result, 'error');
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

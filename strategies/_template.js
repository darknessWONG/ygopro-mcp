// bridge/strategies/_template.js
// Copy this file into bridge/strategies/user/ and rename it, e.g.
//   cp strategies/_template.js strategies/user/my-strategy.js
//
// A strategy answers ONE question: "should this prompt be surfaced to the LLM?"
// Return true  -> surface (the LLM gets to decide).
// Return false -> this strategy does not want to bother the LLM.
//
// Several strategies run on every prompt and their answers are OR-ed: if ANY
// strategy returns true, the prompt is surfaced. A prompt no strategy claims
// (via meta.promptTypes) is surfaced by default, so a broken/missing strategy
// can never hide a prompt silently.
//
// See docs/STRATEGIES.md for the full field reference of `ctx`.
export const meta = {
  id: 'my-strategy',                 // required, unique; also the key under config.strategies
  name: 'My strategy',
  description: 'One sentence: when should the LLM be asked?',
  promptTypes: ['chain'],            // which prompt types this strategy claims
                                     // 'chain' = MSG_SELECT_CHAIN windows (the "do you want to chain?" popup)
                                     // 'effectyn' = "do you want to activate effect?" (12)
                                     // 'yesno' = generic yes/no (13)
  defaultEnabled: true,
  timeoutMs: 50,                     // optional, default from config.strategyTimeoutMs
};

export function evaluate(ctx) {
  // ctx.prompt     - window info (type, windowType, forced, hint, chainSpecount...)
  // ctx.candidates - cards that can be activated right now (code/name/isMine/loc/descText...)
  // ctx.chain      - chain stack; chain.chainingTo = the effect you would chain to
  // ctx.recentEvents - last game messages (id/code/ctrl/...), may be empty on old clients
  // ctx.field      - LP / counts snapshot
  // ctx.config     - this strategy's section from strategies/config.json
  // ctx.helpers    - isMonster/isSpell/isTrap/locName/isOpponent/currentChainIsMonsterEffect...
  // ctx.memory     - per-strategy persistent object (get/set/del), cleared when the process restarts

  const { prompt, candidates } = ctx;

  // Example rule: only claim windows whose candidates are all in a card set.
  const only = new Set(ctx.config.only || []);
  if (!candidates.length) return true; // no candidates -> not our business, let others decide
  const allKnown = candidates.every((c) => only.has(c.name) || only.has(String(c.code)));
  if (!allKnown) return true;          // outside our jurisdiction -> surface

  // ... your interesting-moment logic here, e.g.:
  if (ctx.helpers.currentChainIsMonsterEffect()) return { ask: true, reason: 'opponent monster effect' };
  return { ask: false, reason: 'not an interesting trigger for this card set' };
}

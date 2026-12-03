// bridge/strategies/_template.js
// Copy this file into bridge/strategies/user/ and rename it, e.g.
//   cp strategies/_template.js strategies/user/my-strategy.js
//
// A strategy answers ONE question for the windows it claims: "should this prompt
// be surfaced to the LLM?"  Return one of THREE states:
//
//   true                      -> ask  (surface the prompt)
//   false                     -> filter (do not surface; the bridge auto-declines)
//   null / undefined          -> abstain ("not my window" - no opinion)
//   { ask: true|false, reason } is also accepted; ask:null abstains.
//
// The engine composes strategies: any `true` surfaces, otherwise any `false`
// filters, otherwise (everyone abstained) the prompt is surfaced as a fail-safe.
// Abstain instead of returning true when a window is simply not yours - that is
// what lets several small strategies coexist instead of one giant one.
//
// Optional meta.match(ctx) -> boolean: return false to skip evaluate() entirely
// (counts as an abstain). Useful when the "is this my window" check is cheap.
export const meta = {
  id: 'my-strategy',                 // required, unique; also the key under config.strategies
  name: 'My strategy',
  description: 'One sentence: which windows do you vote on, and how?',
  promptTypes: ['chain'],            // which prompt types this strategy votes on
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

  const { candidates } = ctx;

  // Example: vote only on windows whose candidates are all in a card set.
  const only = new Set(ctx.config.only || []);
  if (!candidates.length) return null;                 // nothing to react with -> abstain
  const allKnown = candidates.every((c) => only.has(c.name) || only.has(String(c.code)));
  if (!allKnown) return null;                          // not my window -> abstain

  // ... your ask/filter logic here, e.g.:
  if (ctx.helpers.currentChainIsMonsterEffect()) return { ask: true, reason: 'opponent monster effect' };
  return { ask: false, reason: 'hand traps only, no interesting trigger' };
}

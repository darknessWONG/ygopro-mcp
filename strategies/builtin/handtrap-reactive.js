// bridge/strategies/builtin/handtrap-reactive.js
//
// "Only bother the LLM when the only reactions available are hand traps, and
// only at moments that matter."
//
// Tri-state: this strategy ONLY votes on windows whose activatable cards are all
// from config.only. Every other window returns null (abstain), so other
// strategies are free to filter/surface it without being vetoed.
export const meta = {
  id: 'handtrap-reactive',
  name: 'Hand-trap reactions only at meaningful moments',
  description:
    'When the only activatable cards are listed hand traps (Veiler/Imperm/Ash...), ask the LLM only for opponent monster effects, new summons or phase changes; abstains on every other window.',
  promptTypes: ['chain'],
  defaultEnabled: true,
};

const SUMMON_IDS = new Set([60, 61, 62, 63, 64, 65]); // SUMMONING/SUMMONED/SPSUMMONING/SPSUMMONED/FLIPSUMMONING/FLIPSUMMONED
const PHASE_ID = 41; // MSG_NEW_PHASE

export function evaluate(ctx) {
  const { candidates, chain, recentEvents } = ctx;
  const interesting = new Set(ctx.config.interesting || ['opponent_monster_effect', 'new_monster', 'phase_change']);
  const only = new Set(ctx.config.only || []);

  if (!candidates.length) return null;                       // nothing to react with -> abstain
  if (only.size === 0) return null;                          // not configured -> abstain
  const inSet = (c) => only.has(c.name) || only.has(String(c.code));
  if (!candidates.every(inSet)) return null;                 // outside this strategy's card set -> abstain

  const top = chain.chainingTo;
  if (interesting.has('opponent_monster_effect') && top && top.isMine === false && top.loc === 4) {
    return { ask: true, reason: `opponent monster effect: ${top.name || top.code}` };
  }
  if (interesting.has('new_monster') && recentEvents.some((e) => SUMMON_IDS.has(e.id))) {
    return { ask: true, reason: 'a summon just happened' };
  }
  if (interesting.has('phase_change') && recentEvents.some((e) => e.id === PHASE_ID)) {
    return { ask: true, reason: 'phase change' };
  }
  return {
    ask: false,
    reason: `only hand traps available (${candidates.map((c) => c.name || c.code).join(',')}) and no interesting trigger`,
  };
}

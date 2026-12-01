// bridge/strategies/builtin/handtrap-reactive.js
//
// "Only bother the LLM when the only reactions available are hand traps, and
// only at moments that matter."
//
// If the current chain window offers nothing but cards from config.only (by name
// or passcode), surface it only when one of config.interesting happens:
//
//   opponent_monster_effect : the effect being chained to is an opponent monster's
//                             effect (chain.chainingTo.loc === 4 && !isMine)
//   new_monster             : a summon happened in the recent events
//                             (MSG_SUMMONING/SPSUMMONING/FLIPSUMMONING ...)
//   phase_change            : a MSG_NEW_PHASE happened recently
//
// Any window whose candidates are NOT all in the configured set is outside this
// strategy's jurisdiction -> return true (surface; other strategies may filter).
export const meta = {
  id: 'handtrap-reactive',
  name: 'Hand-trap reactions only at meaningful moments',
  description:
    'When the only activatable cards are listed hand traps (Veiler/Imperm/Ash...), ask the LLM only for opponent monster effects, new summons or phase changes.',
  promptTypes: ['chain'],
  defaultEnabled: true,
};

const SUMMON_IDS = new Set([60, 61, 62, 63, 64, 65]); // SUMMONING/SUMMONED/SPSUMMONING/SPSUMMONED/FLIPSUMMONING/FLIPSUMMONED
const PHASE_ID = 41; // MSG_NEW_PHASE

export function evaluate(ctx) {
  const { candidates, chain, recentEvents } = ctx;
  const interesting = new Set(ctx.config.interesting || ['opponent_monster_effect', 'new_monster', 'phase_change']);
  const only = new Set(ctx.config.only || []);

  if (!candidates.length) return { ask: true, reason: 'no candidates (not our jurisdiction)' };
  const inSet = (c) => only.has(c.name) || only.has(String(c.code));
  const allKnown = candidates.every(inSet);
  if (only.size === 0) return { ask: true, reason: 'config.only is empty' };
  if (!allKnown) return { ask: true, reason: 'candidates include cards outside config.only' };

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

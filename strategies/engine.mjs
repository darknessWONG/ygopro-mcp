// bridge/strategies/engine.mjs - prompt-decision strategy engine.
//
// Every "should we bother the LLM with this prompt?" decision runs the enabled
// strategies in bridge/strategies/{builtin,user}. Each strategy exports:
//
//   export const meta = {
//     id: 'handtrap-reactive',                  // required, unique
//     name: '...', description: '...',
//     promptTypes: ['chain'],                   // windows this strategy "claims"
//     defaultEnabled: true,
//     timeoutMs: 50,
//   };
//   export function evaluate(ctx) -> boolean | {ask:boolean, reason?:string} | Promise<...>
//
// Semantics: OR. Any strategy returning true -> surface the prompt to the LLM.
// Windows no strategy claims (by promptTypes) are surfaced (fail-safe), as are
// windows where a strategy threw / timed out.
//
// Modes (config.mode): off (never filter, no logging), shadow (log the decision,
// always surface), active (filter when OR == false).
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const MODULE_DIR = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
export const STRATEGY_ROOT = MODULE_DIR;
export const CONFIG_PATH = path.join(MODULE_DIR, 'config.json');
export const LOG_DIR = path.resolve(MODULE_DIR, '..', 'logs', 'filter');

const DEFAULTS = {
  mode: 'shadow',                    // off | shadow | active
  autoAnswer: 'decline',             // how to answer a filtered window (chain only for now)
  filterablePromptTypes: ['chain'],  // prompt types the engine may filter at all
  defaultAskWhenUncovered: true,     // no strategy claims this window -> surface
  failSafeOnStrategyError: true,     // strategy threw/timed out -> surface
  strategyTimeoutMs: 50,
  maxSkipsPerCall: 40,               // safety cap inside control_next
  logDecisions: true,
  strategies: {},                    // per-id overrides: { enabled, config }
};

// ---------------------------------------------------------------- prompt types
const CURMSG_TYPE = {
  10: 'battle', 11: 'idle', 12: 'effectyn', 13: 'yesno', 14: 'option',
  15: 'card', 16: 'chain', 18: 'place', 19: 'position', 20: 'tribute',
  25: 'sort', 26: 'unselect', 140: 'announce', 141: 'announce',
  142: 'announce', 143: 'announce', 30: 'sum', 32: 'counter',
};
export function promptTypeOf(prompt) {
  if (!prompt) return 'unknown';
  if (prompt.sidePending) return 'side';
  if (prompt.tpPending) return 'tp';
  return CURMSG_TYPE[prompt.curMsg] || ('msg' + (prompt.curMsg ?? 0));
}

// windowType: chain_to / select_trigger / priority
// Newer clients expose prompt.windowType directly; otherwise infer:
//   chainSpecount === 0x7f -> select_trigger
//   chainDepth > 0         -> chain_to
//   else                   -> priority
export function windowTypeOf(prompt) {
  if (!prompt) return 'unknown';
  if (typeof prompt.windowType === 'string' && prompt.windowType) return prompt.windowType;
  const spec = Number(prompt.chainSpecount ?? prompt.specount ?? -1);
  if (spec === 0x7f) return 'select_trigger';
  if ((prompt.chainDepth ?? 0) > 0) return 'chain_to';
  return 'priority';
}

// ---------------------------------------------------------------- config / strategies
function readConfig() {
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8').replace(/^\uFEFF/, ''));
    return { ...DEFAULTS, ...raw, strategies: { ...(raw.strategies || {}) } };
  } catch (e) {
    return { ...DEFAULTS, configError: String(e?.message || e) };
  }
}
export function loadConfig() { return readConfig(); }

let strategyCache = { key: '', list: [], errors: [] };

function listStrategyFiles(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) { out.push(...listStrategyFiles(p)); continue; }
    if (!/\.(mjs|js)$/.test(ent.name)) continue;
    if (ent.name.startsWith('_')) continue;
    out.push(p);
  }
  return out;
}

export async function loadStrategies({ force = false, dirs = ['builtin', 'user'] } = {}) {
  const roots = dirs.map((d) => (path.isAbsolute(d) ? d : path.join(STRATEGY_ROOT, d)));
  const files = roots.flatMap(listStrategyFiles);
  const key = files.map((f) => `${f}:${fs.statSync(f).mtimeMs}`).join('|');
  if (!force && key === strategyCache.key) return strategyCache;

  const list = [];
  const errors = [];
  for (const file of files) {
    try {
      const mod = await import(pathToFileURL(file).href + '?v=' + fs.statSync(file).mtimeMs);
      const meta = mod.meta || {};
      if (!meta.id) { errors.push({ file, error: 'missing meta.id' }); continue; }
      if (typeof mod.evaluate !== 'function') { errors.push({ file, error: 'missing evaluate(ctx)' }); continue; }
      list.push({
        match: typeof meta.match === 'function' ? meta.match : null,
        id: String(meta.id),
        name: meta.name || meta.id,
        description: meta.description || '',
        promptTypes: Array.isArray(meta.promptTypes) ? meta.promptTypes : null,
        defaultEnabled: meta.defaultEnabled !== false,
        timeoutMs: Number(meta.timeoutMs) > 0 ? Number(meta.timeoutMs) : null,
        file,
        evaluate: mod.evaluate,
      });
    } catch (e) {
      errors.push({ file, error: String(e?.stack || e?.message || e) });
    }
  }
  list.sort((a, b) => a.id.localeCompare(b.id));
  strategyCache = { key, list, errors };
  return strategyCache;
}

// ---------------------------------------------------------------- context
export function buildContext({ prompt, state, config, memory, strategyConfig, helpersExtra }) {
  const p = prompt || {};
  const st = state || {};
  const candidates = (p.activatableCards || []).map((c) => ({
    code: c.code, name: c.name || '', ctrl: c.ctrl, isMine: !!c.isMine,
    loc: c.loc, seq: c.seq, desc: c.desc, descText: c.descText || '',
    atk: c.atk, def: c.def, lv: c.lv, ty: c.ty, forced: !!c.forced,
  }));
  const chainStack = (p.chainStack || []).map((c) => ({
    link: c.link, code: c.code, name: c.name || '', ctrl: c.ctrl, isMine: !!c.isMine,
    loc: c.loc, desc: c.desc, descText: c.descText || '', forced: !!c.forced,
    summary: c.summary || '',
  }));
  const recentEvents = (p.recentEvents || st.recentEvents || []).map((e) => ({
    id: e.id, name: e.name || '', code: e.code, ctrl: e.ctrl,
    isMine: e.isMine, loc: e.loc, ts: e.ts,
  }));
  const field = st.counts || {};
  const ctx = {
    now: {
      ts: Date.now(),
      turn: p.turn ?? st.turn ?? 0,
      phase: st.phase ?? -1,
      phaseName: st.phaseName || '',
      turnPlayerLocal: st.turnPlayerLocal ?? -1,
      isMyTurn: (st.turnPlayerLocal ?? -1) === 0,
      matchGame: st.match?.game ?? 0,
      mySeat: st.mySeat ?? p.mySeat ?? 0,
      duelStarted: !!st.started,
    },
    prompt: {
      seq: p.seq ?? 0,
      curMsg: p.curMsg ?? 0,
      curMsgName: p.curMsgName || '',
      type: promptTypeOf(p),
      windowType: windowTypeOf(p),
      awaiting: !!p.awaiting,
      forced: !!p.chainForced,
      canDecline: p.canDecline !== false,
      hint: p.hint || '',
      chainSpecount: p.chainSpecount ?? p.specount ?? -1,
      chainDepth: p.chainDepth ?? 0,
      isAttackTarget: !!p.isAttackTarget,
    },
    candidates,
    chain: {
      depth: p.chainDepth ?? 0,
      stack: chainStack,
      chainingTo: chainStack.length ? chainStack[chainStack.length - 1] : null,
    },
    recentEvents,
    field: {
      lp: st.lp || [0, 0],
      handCount: field.hand || [0, 0],
      monsterCount: (st.monsters || [[], []]).map((a) => a.length),
      spellCount: (st.spells || [[], []]).map((a) => a.length),
      graveCount: field.grave || [0, 0],
      deckCount: field.deck || [0, 0],
    },
    deck: st.deckName ? { name: st.deckName } : null,
    config: strategyConfig || {},
    globalConfig: { autoAnswer: config.autoAnswer, mode: config.mode },
    memory: makeMemoryApi(memory),
    helpers: {
      isMonster: (c) => ((c?.ty || 0) & 0x1) !== 0,
      isSpell: (c) => ((c?.ty || 0) & 0x2) !== 0,
      isTrap: (c) => ((c?.ty || 0) & 0x4) !== 0,
      locName: (loc) => ({ 1: 'deck', 2: 'hand', 4: 'mzone', 8: 'szone', 16: 'grave', 32: 'removed', 64: 'extra' }[loc] || ('loc' + loc)),
      isOpponent: (c) => c && c.isMine === false,
      isOwnChainTop: () => chainStack.length > 0 && chainStack[chainStack.length - 1].isMine === true,
      currentChainIsMonsterEffect: () => {
        const top = chainStack[chainStack.length - 1];
        return !!top && top.loc === 4;
      },
      ...(helpersExtra || {}),
    },
  };
  return ctx;
}

function makeMemoryApi(store) {
  const obj = store || {};
  return {
    get(key, dflt) { return obj[key] === undefined ? dflt : obj[key]; },
    set(key, val) { obj[key] = val; return val; },
    del(key) { delete obj[key]; },
    all() { return obj; },
  };
}

// ---------------------------------------------------------------- decision
// Three-state contract for evaluate():
//   true                     -> ask the LLM
//   false                    -> filter (do not surface)
//   undefined / null         -> abstain (no opinion on this window)
//   {ask:true|false, reason} -> same as above; ask:null also abstains
// Any other value is treated as an error and fails safe (surface).
function normalizeResult(r) {
  if (r === true || r === false) return { vote: r, reason: '' };
  if (r === undefined || r === null) return { vote: null, abstain: true, reason: '' };
  if (typeof r === 'object' && 'ask' in r) {
    if (r.ask === null || r.ask === undefined) return { vote: null, abstain: true, reason: String(r.reason || '') };
    return { vote: !!r.ask, reason: String(r.reason || '') };
  }
  return { vote: undefined, reason: 'evaluate returned an unsupported value' };
}

function withTimeout(promise, ms) {
  return new Promise((resolve) => {
    let done = false;
    const t = setTimeout(() => { if (!done) { done = true; resolve({ timedOut: true }); } }, ms);
    Promise.resolve(promise).then((v) => { if (!done) { done = true; clearTimeout(t); resolve({ value: v }); } })
      .catch((e) => { if (!done) { done = true; clearTimeout(t); resolve({ error: e }); } });
  });
}

export function strategiesForPrompt(strategies, promptType) {
  const claimed = strategies.filter((s) => !s.promptTypes || s.promptTypes.length === 0 || s.promptTypes.includes(promptType));
  return { claimed, uncovered: claimed.length === 0 };
}

/**
 * Decide whether to surface this prompt.
 * Returns {ask, reason, mode, results:[{id,result,ms,error,reason}], elapsedMs, configErrors}
 */
export async function decide({ prompt, state, memory = {}, config, dirs }) {
  const cfg = config || readConfig();
  const { list, errors } = await loadStrategies(dirs ? { dirs } : {});
  const type = promptTypeOf(prompt);
  const windowType = windowTypeOf(prompt);
  const started = Date.now();
  const results = [];
  let ask = true;
  let reason = '';

  const enabledList = list.filter((s) => {
    const o = cfg.strategies?.[s.id];
    return (o?.enabled ?? s.defaultEnabled) !== false;
  });
  const { claimed, uncovered } = strategiesForPrompt(enabledList, type);

  if (cfg.mode === 'off') {
    return { ask: true, reason: 'mode=off', mode: 'off', type, windowType, results: [], elapsedMs: 0, configErrors: errors, uncovered: false };
  }

  if (!cfg.filterablePromptTypes.includes(type)) {
    return { ask: true, reason: 'prompt type not filterable', mode: cfg.mode, type, windowType, results: [], elapsedMs: 0, configErrors: errors, uncovered: false };
  }
  if (prompt.chainForced) {
    return { ask: true, reason: 'chain forced', mode: cfg.mode, type, windowType, results: [], elapsedMs: 0, configErrors: errors, uncovered: false };
  }
  if (prompt.canDecline === false) {
    return { ask: true, reason: 'prompt cannot be declined', mode: cfg.mode, type, windowType, results: [], elapsedMs: 0, configErrors: errors, uncovered: false };
  }
  if (uncovered && cfg.defaultAskWhenUncovered) {
    return { ask: true, reason: 'no strategy claims this window', mode: cfg.mode, type, windowType, results: [], elapsedMs: 0, configErrors: errors, uncovered: true };
  }

  for (const s of claimed) {
    const strategyCfg = cfg.strategies?.[s.id]?.config || {};
    const ctx = buildContext({ prompt, state, config: cfg, memory: memory, strategyConfig: strategyCfg });
    const ms = Number(s.timeoutMs || cfg.strategyTimeoutMs || 50);
    const t0 = Date.now();
    // Optional meta.match(ctx): false -> this strategy abstains on the window.
    if (s.match) {
      const mr = await withTimeout(s.match(ctx), ms);
      if (mr && mr.timedOut) {
        results.push({ id: s.id, result: 'timeout', ms: Date.now() - t0, error: `meta.match timeout>${ms}ms` });
        if (cfg.failSafeOnStrategyError) { ask = true; reason = reason || `${s.id}: match timeout`; }
        continue;
      }
      if (mr && mr.error) {
        results.push({ id: s.id, result: 'error', ms: Date.now() - t0, error: String(mr.error?.message || mr.error) });
        if (cfg.failSafeOnStrategyError) { ask = true; reason = reason || `${s.id}: match error`; }
        continue;
      }
      if (mr && mr.value === false) {
        results.push({ id: s.id, result: 'abstain', reason: 'meta.match=false', ms: Date.now() - t0 });
        continue;
      }
    }
    let out;
    try {
      out = await withTimeout(s.evaluate(ctx), ms);
    } catch (e) {
      out = { error: e };
    }
    const elapsed = Date.now() - t0;
    if (out && out.timedOut) {
      results.push({ id: s.id, result: 'timeout', ms: elapsed, error: `timeout>${ms}ms` });
      if (cfg.failSafeOnStrategyError) { ask = true; reason = reason || `${s.id}: timeout`; }
      continue;
    }
    if (out && out.error) {
      results.push({ id: s.id, result: 'error', ms: elapsed, error: String(out.error?.message || out.error) });
      if (cfg.failSafeOnStrategyError) { ask = true; reason = reason || `${s.id}: error`; }
      continue;
    }
    const norm = normalizeResult(out?.value);
    if (norm.vote === undefined) {
      results.push({ id: s.id, result: 'error', ms: elapsed, error: norm.reason || 'invalid result' });
      if (cfg.failSafeOnStrategyError) { ask = true; reason = reason || `${s.id}: invalid result`; }
      continue;
    }
    if (norm.abstain) {
      results.push({ id: s.id, result: 'abstain', reason: norm.reason, ms: elapsed });
      continue;
    }
    results.push({ id: s.id, result: norm.vote, reason: norm.reason, ms: elapsed });
    if (norm.vote) { ask = true; reason = reason || `${s.id}${norm.reason ? ': ' + norm.reason : ''}`; }
  }

  // Tri-state composition:
  //   any strategy votes true            -> surface
  //   else any strategy votes false      -> filter
  //   else (everyone abstained)          -> surface (fail-safe, config.defaultAskWhenUncovered)
  const failSafe = results.some((r) => r.result === 'error' || r.result === 'timeout');
  if (!results.some((r) => r.result === true) && !failSafe) {
    if (results.some((r) => r.result === false)) {
      ask = false;
      reason = reason || 'all voting strategies voted false';
    } else {
      ask = !!cfg.defaultAskWhenUncovered;
      reason = reason || 'all strategies abstained';
    }
  }

  return { ask, reason, mode: cfg.mode, type, windowType, results, elapsedMs: Date.now() - started, configErrors: errors, uncovered: false };
}

// ---------------------------------------------------------------- logging / stats
const stats = { since: new Date().toISOString(), decisions: 0, surfaced: 0, filtered: 0, shadowFiltered: 0, byStrategy: {} };

function bumpStrategy(id, result) {
  const row = stats.byStrategy[id] || (stats.byStrategy[id] = { true: 0, false: 0, abstain: 0, error: 0, timeout: 0, ignore: 0 });
  if (result === true) row.true++; else if (result === false) row.false++;
  else if (result === 'abstain') row.abstain++;
  else if (result === 'error') row.error++; else if (result === 'timeout') row.timeout++; else row.ignore++;
}

export function logDecision(entry) {
  const cfg = readConfig();
  stats.decisions++;
  if (entry.action === 'surface' || entry.action === 'shadow-surface') stats.surfaced++;
  if (entry.action === 'decline') stats.filtered++;
  if (entry.action === 'shadow-surface' && entry.decision?.ask === false) stats.shadowFiltered++;
  for (const r of entry.decision?.results || []) bumpStrategy(r.id, r.result);
  if (!cfg.logDecisions || cfg.mode === 'off') return;
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    const d = new Date();
    const name = `decisions-${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}.jsonl`;
    fs.appendFileSync(path.join(LOG_DIR, name), JSON.stringify(entry) + '\n');
  } catch { /* logging must never break play */ }
}

export function getStats() {
  return { ...stats, byStrategy: JSON.parse(JSON.stringify(stats.byStrategy)), configPath: CONFIG_PATH, logDir: LOG_DIR };
}

// ---------------------------------------------------------------- helpers for logging
export function summarizePrompt(prompt, state) {
  const p = prompt || {};
  return {
    seq: p.seq, curMsg: p.curMsg, type: promptTypeOf(p), windowType: windowTypeOf(p),
    forced: !!p.chainForced, awaiting: !!p.awaiting,
    candidates: (p.activatableCards || []).map((c) => ({ code: c.code, name: c.name, isMine: !!c.isMine, loc: c.loc, descText: c.descText || '' })),
    chainDepth: p.chainDepth ?? 0,
    chainTop: (p.chainStack && p.chainStack.length) ? p.chainStack[p.chainStack.length - 1] : null,
    recentEvents: (p.recentEvents || []).slice(-6),
    phase: state?.phase, phaseName: state?.phaseName, turn: state?.turn, isMyTurn: state?.turnPlayerLocal === 0,
  };
}

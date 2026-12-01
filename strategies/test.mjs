// bridge/strategies/test.mjs - run strategies against recorded prompt fixtures.
//
// Usage:
//   node bridge/strategies/test.mjs --fixture fixtures/prompts/chain-veiler.json
//   node bridge/strategies/test.mjs --dir fixtures/prompts
//   node bridge/strategies/test.mjs --fixture x.json --mode active --verbose
//
// A fixture is {"prompt": {...}, "state": {...}, "memory": {...}} (memory optional).
// The engine is used exactly as in production; per-strategy results are printed.
import fs from 'node:fs';
import path from 'node:path';
import { decide, loadConfig, loadStrategies, summarizePrompt } from './engine.mjs';

function parseArgs(argv) {
  const out = { fixtures: [], dir: null, mode: null, verbose: false };
  for (let i = 0; i < argv.length; ++i) {
    const a = argv[i];
    if (a === '--fixture') out.fixtures.push(argv[++i]);
    else if (a === '--dir') out.dir = argv[++i];
    else if (a === '--mode') out.mode = argv[++i];
    else if (a === '--verbose') out.verbose = true;
    else if (a === '--help' || a === '-h') out.help = true;
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  console.log('usage: node strategies/test.mjs --fixture <file> [--fixture <file>...] [--dir <dir>] [--mode off|shadow|active] [--verbose]');
  process.exit(0);
}
if (args.dir) {
  for (const f of fs.readdirSync(args.dir)) if (f.endsWith('.json')) args.fixtures.push(path.join(args.dir, f));
}
if (!args.fixtures.length) {
  console.error('no fixtures (use --fixture or --dir)');
  process.exit(2);
}

const cfg = loadConfig();
if (args.mode) cfg.mode = args.mode;
const { list, errors } = await loadStrategies();
console.log(`strategies (${list.length}): ${list.map((s) => s.id).join(', ') || '(none)'}`);
if (errors.length) console.log('load errors:', JSON.stringify(errors, null, 2));
console.log(`config: mode=${cfg.mode} filterable=${JSON.stringify(cfg.filterablePromptTypes)}`);

let failed = 0;
for (const file of args.fixtures) {
  let fx;
  try { fx = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); }
  catch (e) { console.log(`\n## ${file}\n  ERROR: ${e.message}`); failed++; continue; }
  const memory = fx.memory || {};
  const d = await decide({ prompt: fx.prompt, state: fx.state || {}, memory, config: cfg });
  console.log(`\n## ${path.basename(file)}`);
  console.log('  prompt:', JSON.stringify(summarizePrompt(fx.prompt, fx.state || {})));
  console.log(`  ask=${d.ask} reason="${d.reason}" mode=${d.mode} type=${d.type} window=${d.windowType} elapsed=${d.elapsedMs}ms`);
  for (const r of d.results) console.log(`    - ${r.id}: ${JSON.stringify(r.result)}${r.reason ? ` (${r.reason})` : ''} ${r.error ? 'ERROR ' + r.error : ''} ${r.ms}ms`);
  if (args.verbose) console.log('  full decision:', JSON.stringify(d, null, 2));
}
process.exit(failed ? 1 : 0);

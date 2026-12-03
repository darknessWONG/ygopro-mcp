# 策略库（prompt filter）：让 LLM 只被打扰该被打扰的窗口

> 适用：`bridge/strategies/`（纯 bridge 侧，**不需要客户端新 build**；`recentEvents`/`windowType`/`chainSpecount`
> 这些增强字段来自 `feat/strategy-fields` 客户端 build，旧客户端缺失时引擎/策略会保守放行）。
> 配套工具：`control_next`（带过滤的主循环）与 `control_filter_stats`（查看过滤统计）。

一句话：**「这个 prompt 值不值得弹给 LLM？」** 由一组**策略**（普通 JS 模块）投票决定。
默认 **`shadow`**（只记录如果过滤会怎样，仍然全部弹出），确认安全后再切 `active`（真的自动放弃无聊窗口）。

```
LLM ─ control_next(seq, timeout) ─┐
                                  ▼
                    bridge/strategies/engine.mjs
                    ├─ 读 config.json（mode / filterablePromptTypes / strategies）
                    ├─ 对每个启用的策略（builtin/ + user/）跑 evaluate(ctx)
                    │     三态组合：任一 true → 弹；否则任一 false → 不弹；全弃权 → 弹（fail-safe）
                    ├─ active 且 ask=false → POST /act?seq&i=-1（decline）→ 等下一个窗口
                    └─ 每次判定追加 logs/filter/decisions-YYYYMMDD.jsonl
                                  │
                        true/超时/maxSkips → 返回给 LLM（带 decision 说明）
```

---

## 0. 目录与文件

| 路径 | 作用 |
|---|---|
| `strategies/engine.mjs` | 引擎：加载策略、组装 `ctx`、`decide()`（三态组合）、决策日志、统计 |
| `strategies/config.json` | 唯一配置：`mode` / 过滤范围 / 每策略开关与参数 |
| `strategies/_template.js` | 策略模板（复制到 `strategies/user/`） |
| `strategies/builtin/*.js` | 内置策略（见 §7） |
| `strategies/user/*.js` | **你自己的策略**（自动加载；`_` 开头的文件跳过） |
| `strategies/test.mjs` | 离线跑 fixtures（不连客户端） |
| `fixtures/prompts/*.json` | 录下来的 prompt 快照（回归用） |
| `logs/filter/decisions-YYYYMMDD.jsonl` | 每次判定的完整记录（见 §6） |

> 策略在 `control_next` 进程内运行；`control_wait_prompt`/`control_actions` 手动循环**不会**经过策略库。

---

## 1. 快速开始（写一个自己的策略）

```powershell
# 1) 复制模板
Copy-Item strategies/_template.js strategies/user/my-strategy.js

# 2) 改 meta.id（唯一）与 evaluate()
# 2.5) 跑引擎自测（三态组合/meta.match/非法值 fail-safe，5 项）
node strategies/self-test.mjs

# 3) 离线验证：拿一个 fixture（或自己在 shadow 日志里抄一个 prompt）
node strategies/test.mjs --fixture fixtures/prompts/veiler-vs-opponent-monster.json --verbose
node strategies/test.mjs --dir fixtures/prompts        # 全部跑一遍（含 select_trigger 样本：curMsg16 + chainSpecount127）

# 4) 先在 shadow 下观察（config.json: "mode": "shadow"）
#    打几局，看 logs/filter/decisions-*.jsonl 里你的策略是否按预期投票
node -e "const fs=require('fs');const f=fs.readdirSync('logs/filter').filter(x=>x.endsWith('.jsonl')).pop();for(const l of fs.readFileSync('logs/filter/'+f,'utf8').trim().split('\n').slice(-20)){const e=JSON.parse(l);console.log(e.ts,e.decision.type,e.decision.windowType,'ask='+e.decision.ask,e.decision.reason)}"

# 5) 信任后切 active（config.json: "mode": "active"），并重启 MCP server
```

**最小策略**：

```js
// strategies/user/no-own-idle-chain.js
export const meta = {
  id: 'no-own-idle-chain',
  name: 'Filter my own idle-phase chains',
  description: 'In my main phase, don\'t ask me about chaining my own optional effects.',
  promptTypes: ['chain'],   // 只"认领"连锁窗口；别的窗口不归它管
  defaultEnabled: true,
};

export function evaluate(ctx) {
  if (!ctx.now.isMyTurn || ctx.now.phase !== 4) return null;    // 不归我管 → 弃权（不要 return true）
  if (ctx.chain.depth === 0) return null;                       // 无连锁目标 → 弃权
  if (ctx.chain.chainingTo && ctx.chain.chainingTo.isMine) return false; // 自己连锁自己 → 可过滤
  return null;
}
```

> **第一原则：不归你管 → `return null`（弃权），不要 `return true`。**
> `true` = "必须弹"，会否决别的策略的 `false`；弃权才不投票。不确定时也要小心：
> 宁可弃权（让其它策略/兜底决定），只有"确定这个窗口该藏"才 `false`。

---

## 2. 引擎如何工作

1. `control_next({since, timeout_ms})` 本地循环：
   - `GET /wait_prompt?since=&timeout_ms=3000`（3s 短轮询，总预算 `timeout_ms` 默认 30000）；
   - 没有 awaiting → 更新 `since` 继续等；
   - 有 awaiting → `GET /state`（拿回合/阶段/LP 等，失败也继续）→ `decide({prompt, state, memory, config})`；
2. `decide` 的硬保护（顺序）：
   - `mode==='off'` → 直接 `ask:true`（不记录、不过滤）；
   - prompt 类型不在 `filterablePromptTypes`（默认只有 `chain`）→ `ask:true`；
   - `prompt.chainForced`（强制连锁）→ `ask:true`；
   - **`prompt.canDecline===false`（不能拒绝的窗口）→ `ask:true`，reason=`prompt cannot be declined`**；
   - 没有策略认领该窗口（`promptTypes` 都不匹配）且 `defaultAskWhenUncovered` → `ask:true`；
   - 否则跑所有"认领"该类型的启用策略（每个独立超时；异常/超时/非法返回值按 `failSafeOnStrategyError` 默认 → `ask:true`），按**三态组合规则**汇总（见 §3.2）；
3. `active` 且 `ask:false` → `POST /act?seq=<seq>&i=-1`（= 拒绝/放弃）→ 记日志 → 继续循环；
   `shadow` → 记日志但**照常返回**该 prompt（`wouldFilter:true` 只是提示）；
4. 返回时机：策略投 true / `timeout_ms` 用尽 / 跳过次数到 `maxSkipsPerCall`（默认 40）；
5. 每次判定（含 shadow）追加一行到 `logs/filter/decisions-YYYYMMDD.jsonl`（`logDecisions:true` 时）。

---

## 3. 策略接口规范

```js
export const meta = {
  id: 'my-strategy',        // 必填，唯一；也是 config.strategies 的 key
  name: '...',              // 可读名
  description: '...',       // 一句话
  promptTypes: ['chain'],   // 认领的 prompt 类型（'chain'|'effectyn'|'yesno'|...；空=认领全部）
  defaultEnabled: true,     // 是否默认启用（config 可覆盖）
  timeoutMs: 50,            // 可选；默认 config.strategyTimeoutMs
  // 可选：廉价预过滤；返回 false 直接弃权（不调用 evaluate）
  match(ctx) { return true; },
};
export function evaluate(ctx) { /* return true | false | null | {ask,reason} | Promise */ }
```

### 3.1 `evaluate(ctx)` 是**三态**（不是布尔）

| 返回值 | 含义 | 结果 |
|---|---|---|
| `true` | **ask**：这个窗口要问 LLM | 弹 |
| `false` | **filter**：这个窗口可以自动 decline | 不弹（`active` 时真 decline） |
| **`null` / `undefined` / `{ask:null}`** | **abstain（弃权）**：不表态，"不归我管" | 不投票，交给其它策略/兜底 |
| `{ask:true, reason}` / `{ask:false, reason}` | 同 `true`/`false`，可带理由（进日志） | 弹 / 不弹 |
| Promise | 支持 async；**超时**（默认 50ms）→ 视为异常 → 弹（fail-safe） | 弹 |
| 其它值 / throw | 非法返回值或异常 | 弹（fail-safe），日志 `result:"error"` |

> ⚠️ **重点：不归你管的窗口请 `return null`（弃权），不要 `return true`。**
> 抛 `true` 意味着"必须弹"，会**否决**别的策略的 `false`；以前没有弃权语义，多条小策略无法共存，只能写成一个大策略。
> 现在弃权不投票 → 多个策略可以各管一块（这是本版本的核心修复）。

### 3.2 组合规则（三态）

1. 任一策略投 **`true`** → **弹**；
2. 否则任一策略投 **`false`** → **不弹**（`active` 时自动 decline）；
3. 否则**全部弃权**（或没有策略认领该窗口）→ **弹**（fail-safe，`config.defaultAskWhenUncovered`）；
4. 任一策略抛异常/超时/非法返回值 → **弹**（fail-safe），日志 `result:"error"`/`"timeout"`。

> 顺序很重要：**`true` 是硬否决（一定会弹）**；`false` 只在没有 `true` 且无异常时生效；弃权不参与。
> `meta.match(ctx)` 返回 `false` 等价于"该策略对本窗口弃权"（不会调用 `evaluate`），适合做便宜的窗口预筛。

### 3.3 其它接口要点

| 项 | 说明 |
|---|---|
| 认领（`promptTypes`） | 只对该类型窗口运行；**不认领＝弃权**，不会让窗口被过滤掉 |
| 未认领窗口 | `defaultAskWhenUncovered:true` 时直接弹（fail-safe） |
| `ctx.config` | 本策略在 `config.strategies[<id>].config` 里的自定义参数（策略自己解释） |
| `meta.match` | 返回 `false` → 直接弃权；抛异常/超时 → 与 `evaluate` 一样 fail-safe 弹 |

> **不要**在策略里发 HTTP / 写文件 / sleep：引擎给的时间预算只有几十毫秒；需要状态用 `ctx.memory`。

---

## 4. `ctx` 完整字段表（对应 `engine.mjs` 的 `buildContext`）

### 4.1 `ctx.now` — 当前局面摘要

| 字段 | 类型 | 含义 | 来源 |
|---|---|---|---|
| `ts` | number | `Date.now()` 毫秒 | 本地 |
| `turn` | number | 回合数 | `/prompt.turn` 或 `/state.turn` |
| `phase` / `phaseName` | number/string | 阶段号/名（`4`=MAIN1 等，见 MCP-INTERFACE §4.1） | `/state` |
| `turnPlayerLocal` | number | 本地视角的回合玩家（0=我，1=对手，-1 未知） | `/state` |
| `isMyTurn` | bool | `turnPlayerLocal===0` | 派生 |
| `matchGame` | number | 第几局（Bo3，1/2/3；0=未知） | `/state.match.game` |
| `mySeat` | number | 服务端座位（0/1） | `/state.mySeat` |
| `duelStarted` | bool | 对局已开始 | `/state.started` |

### 4.2 `ctx.prompt` — 当前窗口

| 字段 | 类型 | 含义 |
|---|---|---|
| `seq` | number | prompt 序号（判定针对的那一窗） |
| `curMsg` / `curMsgName` | number/string | 内核消息 id/名（`16`=SELECT_CHAIN 等） |
| `type` | string | 引擎分类：`chain`/`effectyn`/`yesno`/`option`/`card`/`place`/`position`/`side`/`tp`/… |
| `windowType` | string | **仅当 `curMsg===MSG_SELECT_CHAIN(16)` 时有意义**：`select_trigger`（`chainSpecount===0x7f`）/`chain_to`（`chainDepth>0`）/`priority`；**其它 prompt 一律 `"n/a"`**（客户端直接给；旧客户端缺失时引擎按 `chainSpecount`/`chainDepth` 推断，非链窗口推断结果不可靠 → 策略应只把它当 `curMsg===16` 时的额外信号） |
| `awaiting` | bool | 是否等你回答 |
| `forced` | bool | `prompt.chainForced`：强制连锁（引擎硬保护，永不自动放弃） |
| `canDecline` | bool | 能否不连锁（`false` 时引擎硬保护：**永不自动 decline**，`ask=true` reason=`prompt cannot be declined`） |
| `hint` | string | 客户端提示文本（可能空） |
| `chainSpecount` | number | spec/常用触发计数；`0x7f`(127) = select_trigger 窗口 |
| `chainDepth` | number | 当前连锁层数 |
| `isAttackTarget` | bool | 战斗目标窗（`MSG_SELECT_CARD` 单目标） |

### 4.3 `ctx.candidates` — 本窗口可发动的卡

数组（可能为空），每项：

| 字段 | 含义 |
|---|---|
| `code` / `name` | 卡号 / 卡名（`name` 新客户端回填） |
| `ctrl` / `isMine` | 服务端控制座位 / 是否我方（`isMine == (ctrl === mySeat)`） |
| `loc` / `seq` | 卡片位置（`4`=怪兽区、`8`=魔陷区、`2`=手牌…）/ 该区域序号 |
| `desc` / `descText` | 效果编号 / 效果文本（可能空） |
| `atk` / `def` / `lv` / `ty` | 数值/类型（`ty` 位：1 怪兽 / 2 魔法 / 4 陷阱） |
| `forced` | 是否强制发动 |

### 4.4 `ctx.chain` — 连锁

| 字段 | 含义 |
|---|---|
| `depth` | 连锁层数 |
| `stack` | 成立顺序的连锁数组（link 1..N），元素见下 |
| `chainingTo` | **你要连锁的那一环**（栈顶）；无连锁时为 `null` |

`stack[]` 元素：`link`（第几环）、`code`/`name`、`ctrl`/`isMine`、`loc`、`desc`/`descText`、`forced`、`summary`（一行文本，如 `对手[黑羽-琉风之翼]（怪兽效果）`）。

### 4.5 `ctx.recentEvents` — 最近游戏事件（新客户端才有）

数组，元素 `{id, name, code, ctrl, isMine, loc, ts}`；`id` 是内核 `MSG_*` 编号（如 `60..65` 召唤/特召、`41` 阶段变化）。
**`ctrl` 是服务端座位**（与 `hand`/`chainStack` 一致），**恒有 `isMine == (ctrl === mySeat)`**（BUG-8 统一；`mySeat` 见 `ctx.now.mySeat` / `/prompt.mySeat`）。
旧客户端可能为空 → 策略应保守返回 `true`。

### 4.6 `ctx.field` — 场面计数

| 字段 | 含义 |
|---|---|
| `lp` | `[我方, 对手]` LP |
| `handCount` / `graveCount` / `deckCount` | `[我方, 对手]` 手牌/墓地/卡组数 |
| `monsterCount` / `spellCount` | `[我方, 对手]` 怪兽区/魔陷区张数 |

### 4.7 其余

| 字段 | 含义 |
|---|---|
| `deck` | `{name}` 或 `null`（当前卡组名） |
| `config` | **本策略**的 `config.strategies[<id>].config` 对象 |
| `globalConfig` | `{autoAnswer, mode}`（全局配置快照，只读） |
| `memory` | 持久对象：`get(key, dflt)` / `set(key, val)` / `del(key)` / `all()`；进程重启清空 |
| `helpers` | 便捷函数：`isMonster(c)` / `isSpell(c)` / `isTrap(c)` / `locName(loc)` / `isOpponent(c)` / `isOwnChainTop()` / `currentChainIsMonsterEffect()` |

约束：`ctx` 只读；不要修改 `ctx.prompt`/`candidates`。

---

## 5. 配置 `strategies/config.json`

```json
{
  "mode": "shadow",
  "autoAnswer": "decline",
  "filterablePromptTypes": ["chain"],
  "defaultAskWhenUncovered": true,
  "failSafeOnStrategyError": true,
  "strategyTimeoutMs": 50,
  "maxSkipsPerCall": 40,
  "logDecisions": true,
  "strategies": {
    "handtrap-reactive": { "enabled": true, "config": { "only": ["灰流丽"], "interesting": ["opponent_monster_effect"] } },
    "dedupe-same-code": { "enabled": false, "config": { "maxPerTurn": 1 } }
  }
}
```

| 字段 | 默认 | 说明 |
|---|---|---|
| `mode` | `"shadow"` | `off`=完全不过滤不记录；`shadow`=**只记录**（照常弹，安全默认）；`active`=真过滤（`ask:false` 时自动 `decline`） |
| `autoAnswer` | `"decline"` | 被过滤窗口的应答方式（目前只支持 chain：`i=-1`） |
| `filterablePromptTypes` | `["chain"]` | 引擎**允许**过滤的 prompt 类型；其它类型一律弹 |
| `defaultAskWhenUncovered` | `true` | **全员弃权/没有策略认领该窗口时的兜底**：`true`=弹（fail-safe）；设为 `false` 才会"没人管就不过滤" |
| `failSafeOnStrategyError` | `true` | 策略异常/超时 → 弹 |
| `strategyTimeoutMs` | `50` | 单策略超时（`meta.timeoutMs` 可覆盖） |
| `maxSkipsPerCall` | `40` | `control_next` 单次调用最多跳过几个窗口（防死循环） |
| `logDecisions` | `true` | 是否写 `logs/filter/decisions-*.jsonl` |
| `strategies.<id>.enabled` | 策略 `defaultEnabled` | 单策略开关 |
| `strategies.<id>.config` | `{}` | 策略自定义参数（在 `ctx.config` 里拿到） |

> 改配置后**重启 MCP server** 生效（engine 每次读 config，但 tool 列表/描述在启动时固定）。

---

## 6. 决策日志（复盘用）

`logs/filter/decisions-YYYYMMDD.jsonl`，每行一个 JSON：

```json
{"ts":"2026-11-30T03:12:45.120Z","mode":"shadow",
 "prompt":{"seq":42,"curMsg":16,"type":"chain","windowType":"chain_to","forced":false,"awaiting":true,
           "candidates":[{"code":14558127,"name":"灰流丽","isMine":true,"loc":2,"descText":"..."}],
           "chainDepth":1,"chainTop":{"name":"黑羽-琉风之翼","isMine":false,"loc":4},
           "recentEvents":[],"phase":4,"phaseName":"MAIN1","turn":3,"isMyTurn":false},
 "decision":{"ask":false,"reason":"handtrap-reactive: only hand traps available...",
             "mode":"shadow","type":"chain","windowType":"chain_to","elapsedMs":0.4,
             "results":[{"id":"handtrap-reactive","result":false,"reason":"...","ms":0}],
             "configErrors":[]},
 "action":"shadow-surface","elapsedMs":1}
```

| 字段 | 含义 |
|---|---|
| `ts` | ISO 时间 |
| `mode` | 当时的模式 |
| `prompt` | 窗口摘要（`summarizePrompt`：类型/窗口类型/候选/链顶/recentEvents 最后 6 条/阶段/回合） |
| `decision.ask` / `reason` | 最终结论与理由（哪条策略投了 true） |
| `decision.results[]` | 每策略：`id`、`result`（`true/false/error/timeout/ignore`）、`reason`、`ms` |
| `action` | `surface`（弹）/`shadow-surface`（shadow 下弹，`wouldFilter` 可能为 true）/`decline`（真过滤） |
| `elapsedMs` | 本次 `control_next` 已耗时 |

复盘示例（Windows PowerShell）：

```powershell
$f = Get-ChildItem logs/filter/decisions-*.jsonl | Sort-Object LastWriteTime | Select-Object -Last 1
Get-Content $f | ForEach-Object { $e = $_ | ConvertFrom-Json
  "{0} {1,-12} {2,-14} ask={3,-5} would={4,-5} {5}" -f $e.ts, $e.decision.type, $e.decision.windowType,
    $e.decision.ask, $e.decision.wouldFilter, $e.decision.reason }
# 只看"如果 active 会被过滤"的窗口：
Get-Content $f | ForEach-Object { $e = $_ | ConvertFrom-Json
  if ($e.decision.ask -eq $false) { $e.prompt | ConvertTo-Json -Compress; $e.decision.reason } }
```

判断 shadow 是否值得切 active：**抽 20–30 条 `ask=false`**，逐条问"这窗口我真想让 LLM 看吗？"——有一条后悔就先改策略，别切。

---

## 7. 内置策略

### 7.1 `handtrap-reactive`（默认开）

**行为**：只有当本窗口的可发动卡**全部**在 `config.only`（默认：效果遮蒙者/无限泡影/灰流丽/增殖的G），且满足一个"值得问"的时机（`config.interesting`）时才弹（`true`）；只有手坑、但没有"值得问"的时机 → `false`（过滤）。
**不属于自己的窗口 → `null`（弃权）**，不再越权 `true`，所以可以和别的策略共存。
`interesting` 取值：
- `opponent_monster_effect`：连锁对象是**对手怪兽效果**（`chain.chainingTo.loc===4 && !isMine`）；
- `new_monster`：recentEvents 里有召唤/特召（`MSG_SUMMONING..FLIPSUMMONED` = 60–65）；
- `phase_change`：recentEvents 里有阶段变化（`MSG_NEW_PHASE` = 41）。

**任何候选不在 `only` 里 / 没有候选 / `only` 为空** → `null`（弃权）。

### 7.2 `dedupe-same-code`（默认**关**）

**行为**：同一回合内同一卡号最多问 `config.maxPerTurn`（默认 1）次；之后只含"已问过卡号"的窗口返回 `false`（过滤）。
**没有候选 / `maxPerTurn<=0`（关闭）→ `null`（弃权）**，不否决其它策略。
用 `ctx.memory` 记 `{turn, counts{code:N}}`。**默认关**：它可能藏掉你其实想看的第二次选择；确认模式后再开。

---

## 8. 安全守则

1. **永远先 shadow**：`mode:"shadow"` 下不可能改变对局，只写日志；跑几局+复看日志再切 `active`。
2. **别指望过滤 forced / 非 filterable / 不可拒绝的窗口**：引擎已硬保护（`chainForced`、`filterablePromptTypes`、
   `canDecline===false`、未认领窗口），策略在这些窗口上写什么都不生效——也不需要写。
3. **不属于你的窗口必须弃权（`return null`），不要 `return true`**：`true` 会否决其它策略的 `false`，
   多个小策略就无法共存（旧版的设计缺陷）；弃权不投票，各管一块。
4. **比"误杀"更保守**：漏掉一个"抽到时特召"的成本 >> 多弹十次；不确定就弃权（让别人/兜底决定），
   只有确定该藏才 `false`。
5. **只用 fixtures 回归**：改完 `node strategies/test.mjs --dir fixtures/prompts`，全部策略的结果要符合预期；
   新发现的典型窗口用 shadow 日志抄成 fixture 存进 `fixtures/prompts/`。引擎本身的组合规则用 `node strategies/self-test.mjs` 回归。
6. **不要做"跨窗口的状态推断"以外的事**：策略应该快（<50ms）、纯函数（除 `ctx.memory`）、不发网络请求。
7. **一次只加一条策略**：同时加多条又切 active，出问题不知道谁干的；`control_filter_stats` 的 per-strategy 计数能定位。
8. **`mode:"off"` 是逃生门**：线上觉得不对劲 → 改 `off` 重启 MCP server，立即回到"全部弹"。

---

## 9. 新旧客户端兼容

| 字段 | 来源 | 旧客户端缺失时 |
|---|---|---|
| `prompt.windowType` | `feat/strategy-fields` build 直接提供；**仅 `curMsg===16` 有意义**（其它 prompt 为 `"n/a"`） | 旧客户端缺失时引擎按 `chainSpecount===0x7f` / `chainDepth>0` 推断，**非链窗口可能误标** → 策略只在 `curMsg===16` 时使用它 |
| `prompt.recentEvents` | 同上（也可能在 `/state.recentEvents`） | `ctx.recentEvents=[]` → 依赖它的策略应返回 `true`（保守弹） |
| `prompt.chainSpecount` | 同上 | -1 → `windowType` 推断退化，策略应保守 |
| `candidates[].name` / `ctrl` / `isMine` | `10:26:12+` 已修（seat 语义）；`name` 已回填 | 更老 build 可能缺 `name` → 用 `code` 匹配卡号 |

策略写法建议：

```js
// 依赖新字段的策略：字段缺失就弃权（不要越权 true/false）
if (!ctx.prompt.windowType || !ctx.recentEvents.length) return null;
```

---

## 10. 引擎自测（`strategies/self-test.mjs`）

```powershell
node bridge/strategies/self-test.mjs
```

跑 5 项组合规则回归（全部应 PASS）：
1. `true` + 弃权 → **弹**；
2. `false` + 弃权 → **不弹**（弃权不否决）；
3. 全部弃权 → **弹**（fail-safe）；
4. `meta.match=false` → 弃权（不调用 `evaluate`）；
5. 非法返回值（如 `"yes"`）→ `result:"error"` + **fail-safe 弹**。

自测策略在 `strategies/selftest/`（正常）与 `strategies/selftest-error/`（非法值）——**别把测试策略放进 `user/`**。

---

## 11. 排错

| 症状 | 检查 | 处理 |
|---|---|---|
| 策略没生效 | `control_filter_stats` 的 `loadErrors`；`strategies[]` 里 `enabled` | 修语法/`meta.id`；`config.strategies.<id>.enabled=true` |
| 全是 `ask=true` | `control_filter_stats.mode`（shadow 也会记录）；`filterablePromptTypes` 是否含该类型 | 确认窗口类型是 `chain`；看日志 `decision.reason` |
| 切 active 后对局卡住 | `control_next` 返回 `error:'maxSkipsPerCall reached'` 或 `control_next timeout` | 降低 `maxSkipsPerCall`？不——先查策略是否把**该弹的**窗口投了 false；把 `mode` 改回 `shadow` |
| 策略报错/超时/非法值 | 日志 `results[]` 里 `result:"error"/"timeout"` + `error` 文本 | 修策略（返回值必须是 `true/false/null/{ask}`）；`failSafeOnStrategyError` 默认保证不会因此漏窗口 |
| 别的策略好像"被否决" | 日志 `results[]` 里是否有别的策略 `result:true` | 那个策略在不属于它的窗口**应该弃权（null）**；`true` 是硬否决 |
| 日志没写 | `logDecisions` / `mode=off` / 目录权限 | 打开 `logDecisions`；确认 `logs/filter/` 可写 |
| 想离线复现 | `node strategies/test.mjs --fixture <file> --verbose`；`node strategies/self-test.mjs` | 从 shadow 日志抄 prompt 存成 fixture |

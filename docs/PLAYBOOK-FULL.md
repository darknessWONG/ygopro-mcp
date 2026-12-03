# PLAYBOOK-FULL：YGOPro MCP 全流程操作手册（LLM agent 权威版）

> **读者**：要真正操作这套桥接去排位/局域网打牌的 LLM agent（以及维护它的工程师）。
> **目标**：零歧义——每一步"做什么、调什么、返回什么、怎么判定成功/失败、失败怎么修"。
> **当前客户端构建**：`2026-12-03 14:17:03 / 6,340,096 B`，SHA256 `C7E0BFD4508C78E1652F4031AC03E492A67977A1FCE1BF588F7B5DE2F4FB976B`（`node doctor.mjs --client <exe> --strict-build` 可校验）。
> **权威性**：本文是操作流程的权威；字段级契约见 [`MCP-INTERFACE.md`](MCP-INTERFACE.md)，排位实战记录见 [`RANKED-REPORT.md`](RANKED-REPORT.md)，精简单页见 [`MATCH-PLAYBOOK.md`](MATCH-PLAYBOOK.md)。
> **本文所有示例字段名都按当前客户端真实输出**（可对照 `ranked/logs/playbook-samples/` 下的真实采样）。

---

## 0. 先读这一段（TL;DR）

### 0.1 六条硬规则（违反 = 直接丢房/被踢，LLM 实测踩过）

1. **TP 13 秒铁律**：`STOC_SELECT_TP`（先/后攻）出现后**必须在 13 秒内作答**，否则服务端直接 `eof` 踢人（真实 LLM 连丢两个房就是这个原因）。**当前版（19:05:42 起）默认在 ~2 秒内自动答"后攻"（`res=2`）**（env `YGO_TP_AUTO` / `YGO_TP_AUTO_RES`，实机 `TP auto-answered res=2`；可用 `YGO_TP_AUTO_RES=1` 改为先攻）；人工/外部覆盖**必须在 2 秒内**。优先级：**TP > 一切**。
2. **判死误杀（当前版已修，11:31:00 起 probe 也不再单独判死）**：旧 exe 的 `YGO_NET_DEAD_SILENCE_MS` 默认 10s，会把"自己回合思考中"误判成 `confirmed_dead` → 提示管线冻结 → 被踢；**当前版默认阈值 60s，且我方回合/倒计时/awaiting/busy 时不判死**（`NET ALIVE reason=our-turn-idle`）。**另一旧版 bug：`/tip` 探活连 2 次超时就 `NET DEAD reason=probe-fails` + `disconnected error`**——对手长展开 7.5s 静默会被误踢；`11:31:00` 版起 probe 失败**只置 `probe_failed`**（`NET probe failed ... (defer to passive silence guard)`），判死统一走被动静默；`YGO_NET_PROBE_FAIL_MAX`（默认 5，仅降级/日志）。**旧 exe 仍必须显式设 `YGO_NET_DEAD_SILENCE_MS=600000`（或用 `YGO_NET_PROBE=0` 规避 probe 误判）**。
3. **`MSG_SORT_CARD`（洗牌/排序）响应用裸位序字节、没有长度前缀**：两张卡保持原序 = `hex=0001`。**带长度前缀（如 `020001`）会死循环**（内核反复发同一条）。用 `control_act({seq, hex:"0001"})`。**20:11:00 版已实机验证**（`realMsg=25 len=3 hex=000102`，改直连字节、`UI skip sort -> direct bytes`）。
4. **多怪兽攻击目标（当前版已修复）**：旧版本 `MSG_SELECT_BATTLECMD`/攻击目标选择会被内核拒绝（`curMsg` 15↔10 反复、攻击消耗不结算）。**19:05:42 起、20:11:00 最终版含修复**（`selectMin==0→[0]`、select 直连字节、stale seq/snapshot 防护；LAN 实机 PASS：`send15=2 retry15=0`、`hex=0100`、LP 8000→3900→1850、`loops=0`）。旧 exe 遇到时仍**降级为直接攻击/结束战斗阶段**。
5. **announce 140–143（20:11:00 修复）**：旧版 `curMsg=143` 前会 `awaiting=false` 卡住；当前版 `/actions` 提供 `announce_race/announce_attrib/announce_card/announce_number`，编码 **race/attrib=掩码、card=卡号、number=数值本身**（候选见 `/prompt.announceNumberValues`）。详见 §3.7.3。
6. **prompt 空等 ~90s 会被服务端按 AFK `eof` 踢（MC 排位行为）**：`10:25:14` 版起 **`YGO_PROMPT_AUTO_DEFAULT_MS`（默认 60000，0=关）**：45s 先打 `PROMPT idle warning`，60s 无任何 `CTOS_RESPONSE` 则自动发**保守默认动作**（`PROMPT auto-default msg=.. seq=.. kind=.. after=..ms (idle guard, LLM silent)`），避免意外 EOF。可用 **`/prompt.awaitingSinceMs`** 看已等待毫秒。**不要依赖兜底**：正常决策要快；兜底只是保命。
7. **掉线要自己查（`control_net`）**：长回合/对手长考/换备等对手时，**每 15–30s 调一次 `control_net`**（客户端 `net.heartbeat` 空闲时每 15s 一条；连续操作时不打，属正常）。只有 `alive=false` 或 `state=confirmed_dead/disconnected` 才处理；`state=probe_failed`/`fails` 增长不是断线。`17:33:31` 版起看门狗已修（`clockFresh` 3s 内刷新才算倒计时在走，`our-turn-idle` 不再因过期 `g_timeLeft` 永远豁免），但仍建议 LLM 主动轮询（长考时别只等客户端判死）。**别再设 `YGO_NET_DEAD_SILENCE_MS=600000`**：默认 60000 即可、最多 120000。

### 0.2 十条铁律

1. **一次只操作一个客户端**：控制端口房主 `7788`、客机 `7789`（`YGO_CONTROL_PORT`）；两个客户端在同机时**必须**用不同端口。
2. **主循环只有三步**：`control_wait_prompt(since=上一个 seq)` → `control_actions()` → `control_act_id(id=<选一个>)`。不要自己发明响应字节。
3. **`awaiting=false` 时绝对不要动作**：那不是给你的选择；动作会被内核当成非法响应（`MSG_RETRY`），严重时被服务端踢（`eof`）。
4. **每条 prompt 只回一次**：用 `seq` 去重；重复回同一条会触发 `MSG_RETRY` 并可能被服务器以 `retry` 超限踢掉。
5. **整场胜负只信 `control_match`**：`/state.winPlayer` 是**当前局**的原始座位号（我们 seat 0 时 `winPlayer=1` 表示"我们输了"），不要用它推整场。
6. **排队是长轮询**：`get-room.mjs` 的正常"超时"=还在排队，不是故障；不要疯狂 abort 重排（`cancel=1` 是无效参数）。
7. **`/start` 要反复发**：双方 ready ≠ 开局；每次发 `CTOS_HS_START`，直到 `state.started==true`（以 `STOC_DUEL_START` 为准）。
8. **Bo3 换备必须两端都点 `side_ok`**：一端确认后另一端看到 `side.waiting=true`（瞬时）+ `waitingSeen=true`（sticky）；不要重复点。
9. **决策要快**：单步决策必须 < 60s（目标 < 30s）。服务端对不响应者约 **90s** 后踢人（`eof`），踢前有红色聊天警告。
10. **出问题先取证**：`/net.closeReason`、`/net.lastStocName`、`/state.lastStocName`、`/chat`、`/state.pipeline.recentMsgs`、`/state.retryCount/retryStreak` 是六大证据。

---

## 1. 系统怎么串起来

```
LLM / agent
   │  MCP (JSON-RPC over stdio)
   ▼
bridge/mcp-server.mjs        ← 20 个 MCP 工具（薄桥，返回就是 HTTP JSON 原文，control_match 例外）
   │  HTTP 127.0.0.1:7788（房主）/ :7789（客机）
   ▼
YGOPro 客户端（带控制层的构建，gframe/control*.cpp）
   │  控制层把 HTTP 请求翻译成：真实 UI 点击（注入）/ 内核消息直连 / 只读快照
   ▼
游戏内核 + 服务器（LAN: 127.0.0.1:7911；排位: tiramisu.moenext.com:8911，房间密码由 MC 匹配服务给）
```

### 1.1 三种动作形态（决定"你会看到什么副作用"）

| 形态 | 含义 | 典型 kind | 风险 |
|---|---|---|---|
| **UI 注入**（真实点击） | 控制层在客户端 UI 线程点按钮/卡/格子，走真人同一条路径 | `summon` `spsummon` `set_monster` `set_spell` `activate` `chain` `decline` `yes` `no` `option` `position` `place` `to_bp` `to_m2` `to_ep` `end_battle` | 点击可能因界面动画/弹窗失效，客户端会自动直连回退（日志 `UI fallback`） |
| **内核直连** | 控制层直接发响应字节（无对应 UI 分支时的兜底/自动） | `auto` `attack` `select` `sum` `sort` `counter` `announce` | 不经过 UI，快，但语义是"安全默认"不是"最优" |
| **只读查询** | 不改任何状态 | `/state` `/prompt` `/actions` `/lobby` `/net` `/ui` `/chat` `/msg` `/health` | 无 |

> 结论：**所有对局动作统一用 `control_actions` + `control_act_id`**，不要用底层 `control_act`（那是调试/兜底）。`control_act` 只在需要 `i/hex` 原始编码时使用。

### 1.2 谁负责什么

- `bridge/mcp-server.mjs`：MCP stdio 桥，22 个工具 → HTTP。
- `bridge/get-room.mjs`：登录态的 token → `authUser` → `POST /ygopro/match`（长轮询）→ 打印 `{address,port,password,name,id,stale}`。
- `bridge/ranked-loop.ps1`：连续排位自动化（排队→进房→deck→ready→start→对局→换备→下一局→DUEL_END→重排）。
- `bridge/policy-semantic.mjs`：参考策略（可当 LLM 的替身；LLM 自己操作时**不要同时跑**，会抢动作）。
- `bridge/doctor.mjs`：自检（端口/字段/指纹）。

---

## 2. 工具速查表（20 个，按 `mcp-server.mjs` 实际注册顺序核对）

> 通用约定：**除 `control_match` 外，返回值就是对应 HTTP 端点的 JSON 原文**（失败/异常时 MCP 返回 `isError` 文本，不会静默）。所有工具**无必填参数**，除 `control_act`(`seq`)、`control_act_id`(`id`)、`control_side_move`(`code/from/to`)。

| # | 工具 | 参数 | HTTP | 一句话 |
|---|---|---|---|---|
| 1 | `control_state` | — | `GET /state` | 完整局面（含 `match`/`side`/`net`/`pipeline`） |
| 2 | `control_match` | — | `GET /state` | 整场结果 `{match, summary}`（**中文一句话**） |
| 3 | `control_prompt` | — | `GET /prompt` | 当前 prompt 快照（**不等待**） |
| 4 | `control_wait_prompt` | `since`,`timeout_ms` | `GET /wait_prompt` | 长轮询等下一个 prompt（**主循环原语**） |
| 5 | `control_act` | `seq`,`i`/`hex` | `POST /act` | 底层原始响应（调试/兜底） |
| 6 | `control_ready` | — | `POST /ready` | 点准备 |
| 7 | `control_actions` | — | `GET /actions` | 语义候选（每个 `{id,kind,label}`） |
| 8 | `control_act_id` | `id` | `GET /act_id?id=` | 按候选 id 执行（**首选**） |
| 9 | `control_lobby` | — | `GET /lobby` | 准备界面（座位/ready/人数/卡组数） |
| 10 | `control_deck` | `name`(默认 Blackwing) | `POST /deck?name=` | 预载卡组 |
| 11 | `control_start` | — | `POST /start` | 房主点开始（`CTOS_HS_START`） |
| 12 | `control_surrender` | — | `POST /surrender` | 投降（结束本场，慎用） |
| 13 | `control_chat` | — | `GET /chat` | 最近 50 条聊天（服务器警告在这里） |
| 14 | `control_join` | `ip`,`port`,`pass` | `POST /join` | 进房（连服务器+房间） |
| 15 | `control_msg` | — | `GET /msg` | 最近一条原始服务器消息（调试） |
| 16 | `control_health` | — | `GET /health` | 控制层存活 |
| 17 | `control_side_move` | `code`,`from`,`to`,`n` | `POST /side_swap` | Bo3 换备：移动 N 张卡 |
| 18 | `control_side_done` | — | `/actions`+`/act_id` | Bo3 换备：确认（等价 `side_ok`） |
| 19 | `control_net` | — | `GET /net` | 掉线/卡死检查（每 15–30s；`stallMs`/`oppClockFresh` 判对方卡住） |
| 20 | `control_leave` | — | `POST /leave` | 干净离桌回主菜单（卡住时**优先于 surrender**） |
| 21 | `control_next` | `since`,`timeout_ms` | `/wait_prompt`+`/state`+`/act?i=-1` | **带策略过滤的主循环**：本地循环跳过"无聊窗口"，只在该问/超时/maxSkips 时返回（详见 `docs/STRATEGIES.md`、MCP-INTERFACE §5.12） |
| 22 | `control_filter_stats` | — | bridge 本地 | 过滤统计：模式/计数/每策略命中/`configPath`/`logDir`/`loadErrors` |

### 2.1 逐个工具的返回/适用/失败

#### `control_state`
- **返回**（真实精简）：`{valid,inDuel,started,turn,lp:[我,对],lpOrder:"local",phase,phaseName,curMsg,myPlayer,mySeat,turnPlayerLocal,isMyTurn,winPlayer,winPlayerLocal,isWin,isLoss,isDraw,winReason,winReasonName,match:{...},chainMode,seq,awaiting,sidePending,tpPending,counts:{hand,grave,remove,deck,extra},hand,monsters,spells,grave,banished,extraDeck,chainDepth,chainStack,chainingTo,chainCandidates,canDecline,ui,pipeline,net,resume,deckError,side:{...}}`
- **什么时候用**：需要"全局状态"（选卡组数、LP、场面、match 汇总、网络）。
- **不要**：不要每 100ms 轮询它（2–3s 一次足够）；动作决策用 `/actions`，不要从 `/state` 自己拼响应。
- **失败**：HTTP 连不上 → MCP 报错（`fetch failed`）；客户端没起来时先 `control_health`。

#### `control_match`
- **返回**：`{match:{...}, summary:"比赛结束：你赢了这场 Bo3（2:0）。最后一局原因：对手掉线/失联（DISCONNECT）"}`；旧客户端 `{match:null,fallback:true,summary:"…"}`；离线 `{match:null,fallback:true,error:"fetch failed",summary:"读不到 /state（客户端未连接或控制层无响应）"}`。
- **什么时候用**：任何"结果/比分/是否结束"的问题；每局结束、换备前、`STOC_DUEL_END` 后各调一次。
- **不要**：不要用 `/state.winPlayer` 代替它判断整场。

#### `control_prompt`
- **返回**（真实）：`{seq,curMsg,turn,awaiting,summonable,spsummonable,msetable,ssetable,reposable,activatable,attackable,chains,chainForced,lastChain,selectMin,selectMax,selectCancelable,selectableCount,canBp,canEp,summonableCards:[],...,chains:[],places:[],placesMask,isFirst,placeCoords:"server",sumTarget,sumMode,options:[],chainDepth,chainStack,chainingTo,chainCandidates,canDecline,hint,lastChainEvent}`（`tpPending`/`sidePending` 在换备/先攻阶段出现）。
- **什么时候用**：快速看"现在在问什么"（不阻塞）。
- **不要**：不要用它替代 `control_wait_prompt` 来等下一步（会忙等）。

#### `control_wait_prompt`
- **参数**：`since`=上次处理的 `seq`（首轮传 0），`timeout_ms`（建议 20000–30000）。
- **返回**：同 `control_prompt`；超时返回当前快照（`seq` 不前进 = 没有新 prompt）。
- **判定**：`resp.seq > since && resp.awaiting === true` 才是新决策；`awaiting=false` 时不要动作。
- **失败**：`timeout` 是正常现象（对手回合/等待）；连续超时可查 `control_state.net`。

#### `control_actions`
- **返回**：`{seq,curMsg,awaiting,actions:[{id,kind,label,index?}],sidePending?,tpPending?,reason?}`；典型空动作：`{"actions":[],"awaiting":false,"curMsg":0,"seq":0,"reason":"not awaiting"}`。
- **什么时候用**：每个 prompt 之后**必调**；`kind` 决定怎么选（映射见 §3.7/§5）。
- **不要**：`awaiting=false` 或 `actions=[]` 时不要执行任何动作。

#### `control_act_id`
- **参数**：`id`（整数，来自 `control_actions`）。
- **返回**：`{ok:true,queued:true}`（或 `{ok:false,error:"..."}`）。
- **失败**：`bad id`/`not awaiting`/`stale seq` → 重新取 `/actions`；连续失败查 `retryCount`。

#### `control_act`（底层，少用）
- 参数：`seq` + `i`(int32) 或 `hex`(原始字节)。仅在需要编码特殊响应时使用；一般不用。

#### `control_lobby`
- **返回**（真实）：`{self:0,isHost:true,launchSeat:-1,ready:[0,0],bothReady:false,playerCount:0,players:[],deckMain:0,statuses:[]}`；房间内：`ready:[1,1]`、`bothReady:true`、`players:[{pos,name,ready}]`。
- **判定**：`ready[self]==1` = 我已准备；`playerCount>=2`/`statuses.Count>=2` = 对手进来了。

#### `control_deck`
- **参数**：`name`（对应客户端 `deck/<name>.ydk`，默认 `Blackwing`）。
- **返回**：`{ok:true,queued:true}`；成功后 `/state.deckMain`/`/lobby.deckMain` > 0。
- **失败**：卡组不存在时 `/state.deckError.local` 会置位（`reason/type/code`）。

#### `control_ready`
- **返回**：`{ok:true,queued:true}`；判定 `lobby.ready[mySeat]==1`；重试 1–2s 一次，最多 ~30 次。

#### `control_start`
- **返回**：`{ok:true,queued:true}`；**每 2–3s 重发**直到 `state.started==true`（`STOC_DUEL_START`）。仅房主/launch seat 有效；重复发送是预期行为（latch 修复后安全）。

#### `control_join`
- **参数**：`ip`,`port`,`pass`；返回 `{ok:true,queued:true}`。
- **判定**：`/net.connected==true && /net.joined==true`（重试 4 轮，每轮等 2s×10）。
- **失败**：只弹 LAN 窗口（没真正 join）、密码错（`/chat` 有系统消息）、房已关（`/net.closeReason`）。

#### `control_chat` / `control_msg`
- `chat`：`{chats:["..."]}`（最近 50 条，UTF-8）；**服务器踢人前的警告（AFK/倒计时/非法卡组）就在这里**。
- `msg`：`{id,len,hex}`（最近一条 STOC 原文，调试）。

#### `control_side_move` / `control_side_done`
- 见 §3.9；`side_move` 参数 `code`(卡号)、`from`(side|main|extra)、`to`(main|extra|side)、`n`(默认1)；`side_done` 等价点 `side_ok`。
- `side_move` 返回：`{ok:true,queued:true,main:m,extra:e,side:s}`（预测值）或 `{ok:false,error:"not enough copies in side (have 1, need 2)"}`。
- `side_done` 返回：`{ok:true,queued:true,kind:"side_ok"}` 或 `{ok:false,error:"counts must match",sideError:"counts must match"}`。

---

## 3. 完整生命周期（Bo3 排位 / LAN 都适用）

### 3.1 排队拿房（`get-room.mjs`）

**做什么**：用登录 token 调 `POST https://sapi.moecube.com:444/ygopro/match?arena=athletic&locale=zh-CN`（HTTP Basic: `username:u16Secret`），这是**长轮询**：配到对手才返回房间；没对手就一直挂着。

**判定成功**：stdout 打印 `{"address":"tiramisu.moenext.com","port":8911,"password":"...","name":"...","id":1173810,"stale":false}`（`password` 非空、`id` 匹配 `MC_ACCOUNT_ID`）。

**关键语义**（源码见 `mycard/ygopro-match` 分支 `arena` 的 `main.js`）：

| 现象 | 含义 | 处理 |
|---|---|---|
| 长时间无输出 | 还在排队（正常） | 保持等待；不要频繁 abort |
| `409` | 该账号已在 `playingPlayerPool`（已配到房/未结束）且 `reconnect:"drop"` | 查是否残留；`POST /ygopro/match/finish?usernameA=<name>` 清理（仅确认无进行中对局时） |
| `200` 但 password 与上次相同 | reconnect 模式返回旧房（stale） | `stale:true` → 等 20s 重排（`ranked-loop.ps1` 逻辑） |
| 180s+ 无响应 | athletic 队列无人（深夜常见）或前置故障 | 可换 `arena=entertain` 试一次区分；或等白天 |
| `cancel=1` | **无效参数**（服务端忽略）；取消=客户端 abort 请求 | 不要依赖它 |

**现行 `get-room.mjs` 超时**：首连 20s、leave 重试 240s（旧版本曾用 10 分钟长轮询，日志里会出现 `Error: match long-poll timeout`）。**超时不是故障**，只是"没配到"。

### 3.2 进房

**做什么**：`control_join({ip, port, pass})`（HTTP `POST /join?ip=&port=&pass=`）。

**判定成功**（全部满足）：
- `/net.connected == true`
- `/net.joined == true`
- 日志出现 `NET connected` / `NET joined room`（客户端控制日志）

**重试策略**：4 轮，每轮等 `connected && joined`（每 2s 查，最多 10 次）；仍失败 → `/leave` 后重排。

**常见失败**：
- 只弹出 LAN 窗口、`joined` 仍 false → 密码里 `+`/`/` 没 URL 编码（`encodeURIComponent`）。
- 房已关/密码错 → `/net.closeReason` 变成 `eof`/`error`，`/chat` 可能有系统消息。
- `connected=true, joined=false` → 还在等服务器回包，再等 2–5s。

### 3.3 选卡组

**做什么**：`control_deck({name:"BlackwingHT2S"})`（HTTP `POST /deck?name=`）。

**判定成功**：`/state.deckMain > 0`（如 40/41）且 `/lobby.deckMain >= 40`；客户端日志 `deck: select combo name=... -> confirmed`（或 `deck: load ok`）。

**卡组要求**：
- 主卡组 40–60、额外 ≤15、备牌 ≤15（`/state.side.limits`：`mainMin:40,mainMax:60,extraMax:15,sideMax:15`）。
- 排位要符合当前 lflist（不合规时 `/state.deckError.local.reason` 会给出原因，或进房后服务器发 `STOC_ERROR_MSG{msg:2(DECKERROR), code:DECKERROR_*}`）。
- Bo3 换备卡组必须保证 main/extra/side 张数**不变**（只换卡，不改数量），否则 `side_ok` 报 `counts must match`。

### 3.4 准备（`/ready`）

**做什么**：`control_ready()`，每 1–2s 一次，最多 ~30 次。

**判定成功**：`/lobby.ready[mySeat] == 1`（`mySeat` 来自 `/state.mySeat`，常见 0）。

**注意**：`ready` 是可重复的；不要等"对手也 ready"才发自己的。

### 3.5 开始（`/start`）——双方 ready ≠ 开局

**做什么**：`control_start()`，每 2–3s 一次，最多 ~20 次，**直到 `state.started==true`**。

**判定成功**：`/state.started == true`；客户端日志 `STOC_DUEL_START`；随后 `DUEL_START reset result state (match game N)`。

**为什么反复发**：服务端只在收到 `CTOS_HS_START` 时才推进；`lobby.bothReady=true` 不等于开局（历史坑：ready latch / start latch）。重复发送安全（客户端 latch 已修）。

**失败**：发满 20 次仍 `started=false` → 保存 `/state`、`/lobby`，`/leave` 重排；若日志有 `HS_NOTREADY`/`not host`，说明座位不对（launch seat 不是我们）。

### 3.6 先/后攻（TP）——**13 秒硬上限，最高优先级**

**判定**：`/prompt.tpPending == true` 或 `/actions` 里有 `kind:"tp"`。

**做法（收到就必须立刻处理，不要先查别的）**：`/actions` 会返回两条：
```json
{"id":0,"kind":"tp","label":"tp first (index=1)","index":1}
{"id":1,"kind":"tp","label":"tp second (index=2)","index":2}
```
调 `control_act_id({id:0})` = 先攻，`{id:1}` = 后攻。

**13 秒铁律**（服务端对 `STOC_SELECT_TP` 有超时，超时直接 `eof`）：
- 从看到 `tpPending=true` 起，**13 秒内必须提交**；LLM 实测"连丢两个房"就是这个。
- **当前版（19:05:42 起，20:11:00 含）**：控制驱动下默认 **~2 秒内自动答"后攻"（`res=2`）**（env `YGO_TP_AUTO` / `YGO_TP_AUTO_RES`；`YGO_TP_AUTO_RES=1` 可改为先攻；实机日志 `TP auto-answered res=2`），无需 LLM。要人工/外部覆盖 → **2 秒内**给出选择。
- 旧 exe + 人工驱动：**收到即答**（不要等 LLM 思考）；不确定就选先攻（`id=0`）。

**日志**：客户端 `TP choice res=1 (from control)`；policy 侧 `TP-PICK first (index=1)`。

**LAN 特例**：测试可用环境变量 `YGO_TP=1|2` 让客户端自动应答（不经过 LLM）。

### 3.7 对局决策循环（核心）

```
loop:
  p = control_wait_prompt(since=lastSeq, timeout_ms=25000)   # 只为"等下一个待答窗口"
  a = control_actions()                                       # 新鲜：用它判断 awaiting/seq/候选
  if !a.awaiting or a.actions.length==0: continue              # 不要动作
  选 id（按 kind 语义，见下表）
  control_act_id(id)
  lastSeq = a.seq                                             # 用 actions 的 seq（新鲜）
```

**想要更少打扰 → 用 `control_next`（先 shadow）**（`feat/strategy-filter` 起）：

- `control_next({since, timeout_ms})` 在 **bridge 本地循环**：等 prompt → 策略库判定"值不值得弹" → 不值得就自动 `decline` 继续等下一个；只在"该问"/超时/`maxSkipsPerCall` 时返回。
- 返回 `{ok,awaiting,prompt,actions,decision,filtered,filteredCount,elapsedMs}`；`decision.ask=true` 时照常 `control_act_id` 动作。
- **默认 `shadow`**（`bridge/strategies/config.json` 的 `mode`）：只写日志、**仍然全部弹**——先用它观察"如果过滤会挡掉哪些窗口"，确认安全再切 `active`。
- 手动/调试仍用 `control_wait_prompt` + `control_actions`（不经过策略库）；看过滤统计用 `control_filter_stats`，细节见 [`STRATEGIES.md`](STRATEGIES.md)。

**`control_wait_prompt` 语义（BUG-2，`14:53:57` 已修）**：
- **现版本语义**：阻塞到"新的且 `awaiting=true`"的 prompt（`seq>since && awaiting`）；超时返回当前最新快照。
- **旧版（≤15:34:59，已修）行为**：`awaiting=false` 时**立刻返回旧快照**（`seq` 重复、字段旧），不能用来判断进度。
- **正确做法（无论版本都建议）**：
  - 判断进度/当前状态 → `control_state` / `control_actions`（新鲜）；
  - 想轮询看看 → `control_prompt`（非阻塞）；
  - `wait_prompt` 只当"停下来等下一个决策点"；拿到返回值后仍建议用 `control_actions` 核对 seq/kind 再动作；
  - 回动作的 seq 用 `control_actions.seq`；旧版旧快照不能判断"链推进到哪/对手做了没有"。

**kind → 选择语义**（完整表见 `MCP-INTERFACE.md` §5；这里给决策要点）：

| kind | 何时出现 | 怎么选 |
|---|---|---|
| `summon`/`spsummon`/`set_monster`/`set_spell` | `MSG_SELECT_IDLECMD` | 按场面/策略选卡（label 含 `code/lv/tuner`） |
| `activate` | 可发动（含手坑/陷阱） | 想发动选它；注意 `CHAIN` 语义 |
| `to_bp`/`to_ep` | 主阶段 | 进战阶/结束回合 |
| `attack` | `MSG_SELECT_BATTLECMD`（直连） | 选攻击/直接攻击 |
| `to_m2`/`end_battle` | 战阶 | 进主2/结束战阶 |
| `chain`/`decline` | `MSG_SELECT_CHAIN` | 接/不接连锁；`canDecline=false` 时必须接 |
| `yes`/`no` | 是否系 | 1/0 |
| `option` | 多效果选择 | 选第 N 个（默认 0 可能不是最优） |
| `position` | 表示形式（`MSG_SELECT_POSITION`=19） | **按 `/prompt.selectablePositions` 掩码动态生成**：`attack position (face-up ATK)` / `attack position (face-down ATK / set)` / `defense position (face-up DEF)` / `defense position (face-down DEF / set)`；**当前构建（`17:22:16`）按 `label` 选**（action JSON 只有 `id/kind/label`，**无 `index`**；`index` 字段自下个 build（>17:22:16）起提供），`act_id` 内部按 label 编码 POS 值（日志 `i=1/2/4/8`），别用 1/2 猜；单 bit 掩码客户端自动应答；旧版写死 `defense=0x02`（=里侧攻击，非法响应导致 `seq` 连发）已修 |
| `place` | 放格子 | 选合法格（label 带 bit/mask/ctrl/loc/seq） |
| `select` | 选卡（旧版唯一一条） | 选前 N 张（N=`selectMin`）——单目标时**永远选第一只**，攻击目标别用 |
| **`select_card`（15:18:21 起，单目标）** | `MSG_SELECT_CARD/TRIBUTE/UNSELECT_CARD` | **每个候选一条**（`index=i`，label `attack target: card #i code=.. atk=.. def=.. loc=.. seq=..`）；**攻击目标必须按 `atk/def` 选这张**（编码 `[1][seqNo]`） |
| **`select_auto`（15:18:21 起）** | 同上 | 兜底：`[n][seqNo...]`；**单目标 = 永远第一只（旧行为）**——有对象的攻击不要用 |
| `sum`/`counter`/`sort`/`announce` | 素材/指示物/排序/宣言 | 安全默认；**`sort` 必须用 `control_act` 的裸字节 hex，见 §3.7.1** |
| `auto` | 无 UI 分支的确认类 | 选它（安全默认） |
| `tp`/`side_ok` | 开局前/换备 | 见 §3.6/§3.9 |
| `side_move` | 不通过 actions 暴露 | 用 `control_side_move` |

**铁律**：
- **`seq` 去重**：同一条 prompt 只回一次；`awaiting=false` 不做动作。
- 动作提交后客户端可能立刻置 `awaiting=false`（正常）；下一轮重新 `wait_prompt`。
- 服务器对 `MSG_RETRY` 有计数（`/state.retryCount/retryStreak`）；连续重试说明编码/状态不对，**停下来重新读 `/actions`**，不要连发。
- 非法合成响应（`realMsg != synthMsg`）会触发 RETRY 死循环；发现 `retryStreak` 上涨先 `control_state` 对 `curMsg`。
- **60s 内答不了就别硬等**：`10:25:14` 版起客户端会按 `YGO_PROMPT_AUTO_DEFAULT_MS`（默认 60000）自动发保守默认（`to_ep`/`decline`/`no`/最小 select 等）保命；你能自己答就自己答（`/prompt.awaitingSinceMs` 看已等多久，别拖到 60s）。
- **攻击目标必须用 `select_card` 按 `atk/def` 选**（`15:18:21` 版起）：`/prompt.isAttackTarget==true` 时，`/actions` 会为**每个候选**给一条 `kind:"select_card"`（label `attack target: card #i code=.. atk=.. def=.. loc=.. seq=..`）；选哪个 id 由你按 `atk/def` 决定。**不要用 `select_auto` / 旧 `id=0`**——单目标时它们永远选 `selectable[0]`，这正是旧版"有对象攻击不结算/总是打第一只"的根因。`select_card` 编码：`[1][候选 seqNo]`；多选（`selectMin>1`）才用 `select_auto`（`[n][seqNo...]`）。

#### 3.7.1 `MSG_SORT_CARD`（洗牌/排序）的响应格式——裸字节、**无长度前缀**

`kind:"sort"` 的响应是**逐张卡的位序字节序列**（第 i 字节 = 第 i 个位置放原来第几张卡），**没有 u16/u32 长度前缀**：

```text
# 2 张卡，保持原顺序（最常用，安全默认）
control_act({ seq: <当前 seq>, hex: "0001" })
# 3 张卡，顺序 0,2,1
control_act({ seq: <当前 seq>, hex: "000201" })
```

- **错法**：加长度前缀（如 `020001`、`00020001`）→ 内核认为响应不合法，反复发 `MSG_RETRY`/同一条 prompt → **死循环**（`retryStreak` 涨），严重时被服务端踢。
- 判定成功：动作后 `seq` 前进、`curMsg` 变化；日志无连续 `MSG_RETRY`。
- 若客户端策略层已经自动处理 `sort`（出现 `kind:"sort"` 时直接选它），LLM 不需要手写 hex；只有要自定义顺序时才用 `control_act`。
- **当前状态（2026-11-15 20:11:00 最终版）**：裸位序无前缀 **已实机验证** —— `realMsg=25 len=3 hex=000102`（3 张卡裸字节、无前缀），prompt 正常前进、无 `RETRY`；并改为**直连字节**、不再走 UI fallback（日志 `UI skip sort -> direct bytes`）。

#### 3.7.2 多怪兽攻击目标——**已修复（19:05:42 起，20:11:00 最终版含）**

- **旧版本现象**：选攻击目标（`MSG_SELECT_BATTLECMD`→目标选择）被内核拒绝：`curMsg` 在 **15↔10** 之间反复、攻击不结算、回合推进不了。
- **19:05:42 版修复**：`selectMin==0 → [0]`（空选择直接选第 0 项）、select 走直连字节、stale seq/snapshot 防护。
- **LAN 实机验收**：`send15=2 retry15=0`、`hex=0100`、LP `8000→3900→1850`、`loops=0` —— PASS。
- **旧 exe 仍需降级**：不要重试同一目标；改选 **直接攻击**（若可选）或 **`to_m2`/`end_battle`/`to_ep`** 结束战斗阶段。
- 判定修复后正常：`/state.curMsg` 不再 15↔10 交替、`retryStreak` 不涨、攻击正常结算。

#### 3.7.3 `announce` 140–143（race/attrib/card/number）——**已修复（20:11:00 版），已实机验证**

- **旧版本现象**：`curMsg` 到 143（`MSG_ANNOUNCE_NUMBER`）之前会 `awaiting=false` 卡住——announce prompt 没被发布，LLM 拿不到决策点。
- **20:11:00 版修复**：`kPromptMsgs` 纳入 `MSG_ANNOUNCE_RACE(140)` / `ATTRIB(141)` / `CARD(142)` / `NUMBER(143)`；`/prompt.announceNumberValues` 暴露 NUMBER 的可用数值；`/actions` 提供 `announce_race` / `announce_attrib` / `announce_card` / `announce_number`。
- **怎么答**（选 `id` 即可，编码由客户端负责；若要 `control_act` 手写）：
  | kind | 响应编码 |
  |---|---|
  | `announce_race` | 种族**掩码**（多个可用 `\|` 组合） |
  | `announce_attrib` | 属性**掩码** |
  | `announce_card` | 卡号（passcode） |
  | `announce_number` | **数值本身**（不是下标；候选见 `/prompt.announceNumberValues`） |
- 判定成功：动作后 `seq` 前进、`curMsg` 离开 143、`awaiting` 变化；无 `MSG_RETRY`。
- 状态：**已实机验证**（`ANNOUNCE number values=5` → `SEND RESPONSE realMsg=143 i=1` → `firstid=25(SORT_CARD)` 前进、无 RETRY、无卡住）。

### 3.8 一局结束

**判定**：`/state.winPlayer >= 0`（raw 座位；我们 seat 0 时 `1`=对手赢）或 `isWin/isLoss`；`winReasonName` 为原因（`LP_ZERO`/`SURRENDER`/`DISCONNECT`/`DECK_OUT`/`TIMEOUT`/`UNKNOWN`）。

**同时**：`/state.match.games` 追加一条 `{game,win,winnerSeat,reason,reasonName}`，`match.gamesWonLocal/gamesWonOpp` 更新。

**日志**：`MSG_WIN player=.. localPlayer=.. isWin=..`。

**接着**：Bo3 会进入换备（§3.9）；单局（非 match）可能直接 `STOC_DUEL_END`。

### 3.9 换备（Bo3，两端都要做）

**触发**：服务器发 `STOC_CHANGE_SIDE`；客户端日志 `SIDE pending: waiting for LLM side_ok`；`/state.side.pending=true`、`/actions` 出现 `{id:0,kind:"side_ok",label:"keep side deck (no changes) and continue"}`。

**读状态**：`/state.side`：
```json
{"available":true,"pending":true,"waiting":false,"waitingSeen":false,"lastWaitMs":0,"elapsedMs":0,
 "main":[{"code":...,"name":"...","count":N}],"extra":[],"side":[],
 "counts":{"main":40,"extra":15,"side":15},"pre":{"main":40,"extra":15,"side":15},
 "limits":{"mainMin":40,"mainMax":60,"extraMax":15,"sideMax":15},"error":null}
```

**换牌（可选）**：`control_side_move({code, from:"side", to:"main", n:1})` → `POST /side_swap?code&from&to&n`
- 成功：`{"ok":true,"queued":true,"main":41,"extra":15,"side":14}`（预测值；再读 `/state.side.counts` 确认）
- 失败：`{"ok":false,"error":"not enough copies in side (have 1, need 2)"}` / `from/to must be main|extra|side` / `side swap pending, retry`
- 允许方向：`side↔main`、`side↔extra`（即 `side→main`、`side→extra`、`main→side`、`extra→side`）
- **必须保持 main/extra/side 张数与 `pre` 一致**（只换不加减），否则 `side_ok` 拒绝。

**确认**：`control_side_done()`（= `/actions` 找 `kind:"side_ok"` → `/act_id?id=0`）
- 成功：`{"ok":true,"queued":true,"kind":"side_ok"}`；日志 `SIDE ok clicked (from control) visible=1`
- 失败：`{"ok":false,"error":"counts must match","sideError":"counts must match"}`（先修回张数）；`side swap pending, retry`/`side prompt not published yet, retry`（等 100–300ms 重试）

**等待对手**：`side.waiting=true`（瞬时，可能只有 0–16ms）+ `waitingSeen=true`（sticky）；**不要重复点 side_ok**。对手掉线/超时用 `/net` 判断。

**关键**：**只有双方都 `side_ok`，服务器才会发下一局 `DUEL_START`**。一端确认后另一端没动，你会一直停在 `waiting`。

**换备纪律（`side_ok` label / `changed`）**：
- `/actions` 在 `sidePending` 时：action 元素只有 `id/kind/label`；**`changed`/`counts`/`sideError` 是返回对象的顶格字段**（与 `actions[]` 同级）。
- 换备前先看 **`changed`** 和 **`counts`**：`changed:true` = 本轮真的换过牌；**`counts` 相等 ≠ 没换牌**（合法互换后张数仍守恒）。
- `label` 三态：`keep side deck (no changes) and continue`（没换过）/ `confirm side deck (changed) and continue`（换过）/ `counts mismatch: fix main/extra/side counts before confirming`（张数不对，先修）。
- **若看到 `no changes` 但 `changed:true`**：旧版 label 写死 bug（≤ `2026-11-27 15:03:45`，task-35/36 遗留）→ 升级即可；**用 `changed` 判断，不要据此重复换牌**。
- **重复 `control_side_move` 会把 40/15/15 换重**（比如把已换出的牌再换一次），`changed:true` 后不要再重复换同一张；`sideError:"counts must match"` 时先按 `counts/limits` 修回再 `side_ok`。

**LAN 特例**：`YGO_SIDE_AUTO=1` 可让客户端自动确认（测试用）。

### 3.10 下一局（Game2/3）

**判定**：日志 `DUEL_START reset result state (match game 2) winPlayer=-1 awaiting=0 tp=0 side=0`；`/state.winPlayer` 重置 `-1`；`/state.match.game` 从 1 → 2；`side` 清空。

**然后**：重新 TP（§3.6）→ 决策循环（§3.7）。

### 3.11 整场结束

**判定**（任一）：
- `/state.lastStocName == "STOC_DUEL_END"` 或 `/net.lastStocName == "STOC_DUEL_END"`
- `/state.match.over == true`（Bo3 到 2 胜）

**报告**：`control_match()` → `summary`（例：`比赛结束：你赢了这场 Bo3（2:0）。最后一局原因：对手掉线/失联（DISCONNECT）`）。

**收尾**：`control_leave()`（`POST /leave`，干净回主菜单）→ 重新排队（`get-room.mjs`）。卡住时也用它（优先于 `control_surrender`）。

**生命周期（新 build 起，`fix/duel-end-reset`）**：`STOC_DUEL_END` / 掉线后 `inDuel/started` 会自动复位（`/state.deadGame` 变 false），**match over 后不需要重启客户端**——直接 `/leave` 重排即可。
旧版（≤ 本 build）会卡在 `actionSignal.Wait()`/`closeDoneSignal.Wait()`，`/leave` 返回 ok 但状态不变 → 只能重启客户端；驱动侧临时用 `/net.deadGame`（或 `inDuel && !joined`）判死局再重启。

### 3.12 异常与判定（每种都给"依据 + 动作 + 日志关键字"）

| 异常 | 判定依据 | 该做什么 | 日志/字段关键字 |
|---|---|---|---|
| **空房**（进房后没人来） | `lobby.playerCount<2`/`statuses.Count<2` 持续 ≥35s（`ranked-loop -EmptyRoomSec`） | `/leave` → 重排 | `room is empty, waiting up to 35s` |
| **对手静默**（回合不动） | `winPlayer<0 && !awaiting && !sidePending && !tpPending` 且 `lastProgress` >150s（`-SilentAbortSec`） | 存证（state/net/截图）→ `/leave` 重排 | `silent duel for Ns (turn=.. curMsg=.. timeLeft=..)`；`NOPROMPT` |
| **对手挂机但有时间** | `timeLeft<=5` 且 idle >300s | `control_surrender` 结束本场再重排 | `opponent idle for Ns` |
| **连接断开** | `/net.state=="disconnected"`；`/net.closeReason` ∈ `eof/error/stop/exit` | 中止本场、重排；可先试 `/join` 同房重连（有 journal 时） | `connection lost ... closeReason=.. sinceStoc=..`；客户端 `NET disconnected reason=..` |
| **应答后服务端静默 → 断线（BUG-1，外部断线）** | **应答已发出**（`SEND RESPONSE ... i=1` / `UI action ... verified`）后**无任何 STOC**、probe 连续超时（`fails=1..5`）、最终 `NET disconnected reason=error`；`match.games` 可能为空 | **外部断线（D-DISCONNECT，服务端/网络侧），不是自己操作问题**；整场可能作废 → `control_leave`/杀客户端后重排即可；复现第 2 次按 `PITFALLS-2026-11.md` 取证 | `NET probe timeout fails=..`、`NET silence diag since=..`、`NET disconnected reason=error`、`match.games` 空 |
| **AKF 被踢前兆** | `/chat` 出现 `afk/倒计时/警告/将视为/超时` 等红字（服务端 90s 前警告） | 立刻处理当前 prompt；无动作可做 → surrender 干净结束 | `CHAT-WARN detected` |
| **stale room** | `get-room` 返回的 password 与上次相同（`stale:true`） | 等 20s 重排 | `stale room; wait 20s` |
| **MC API 超时** | 10 分钟+ 长轮询无房 / `match long-poll timeout` / `fetch failed` | 继续等/暂停；夜间队列空属正常；8 次失败可 pause 5–10 分钟 | `MC API unreachable (8 fails) -> pause 300s` |
| **客户端崩溃** | `/health` 无响应、进程消失 | 杀残留 → 重启 → 重排；保留 `control_crash.log`/`error.log` | `client gone (control layer down)`；`Failed to load card database` |
| **replay 阻塞** | 结算后不再前进；日志 `STOC_REPLAY` | 新客户端控制驱动已自动跳过（`replay: dialog skipped`）；旧客户端需 `YGO_SUPPRESS_MODALS` | `replay: dialog skipped (control-driven, no wait)` |
| **非法合成响应** | `retryStreak` 上涨、`MSG_RETRY` 连发 | 停手 → `control_state` 对 `curMsg`，只按 `/actions` 的真实 kind 选 | `retryCount/retryStreak`、`MSG_RETRY` |
| **ready latch** | 发了 ready 但 `lobby.ready[self]!=1` | 反复发（1–2s）；查 `/lobby.launchSeat` | `ready: clicking HP_READY via UI` |
| **start latch** | 双方 ready 但 `started=false` | 反复 `/start`（2–3s，≤20 次） | `start: HS_START #N`；`STOC_DUEL_START` |
| **deadline 从排队算** | 排队耗时吃掉了整场预算 | 每场计时**从 `duel started` 开始**（ranked-loop 已改为 `/state.started` 后开始） | `MATCH N done ... dur=` |
| **ghost room** | 直连 arena 服后 lobby 只有 `{pos:1,ready:true}` 的对手；ready 就退出 | 不要直连清理；`/leave` 重排（或等房间超时） | `players:[{pos:1,ready:true}]` |
| **`cancel=1` 无效** | 以为能取消排队却仍在等 | 取消 = abort 当前请求；不要用 `cancel=1` | —（见 `match-queue-research.md`） |
| **fetch headersTimeout** | Node fetch 报 `UND_ERR_HEADERS_TIMEOUT`/`Headers Timeout` | 长轮询不要用默认 300s？用脚本自带超时；重试即可 | `HeadersTimeoutError` |
| **YGO_TP/side 卡住** | LAN 测试设置 `YGO_TP`/`YGO_SIDE_AUTO` 后仍等 prompt | 确认客户端版本支持；检查 `/prompt.tpPending`/`sidePending` | `TP choice res=`、`SIDE ok clicked` |

---

### 3.13 打牌纪律 / 时间预算（必须遵守，否则 TIMEOUT 判负）

**背景（真实）**：MC 排位 Game1 因 `reason=3 TIMEOUT` 判负——240 秒回合时钟被"每步查卡、翻文档、反复全量读状态"耗尽。客户端不慢，是**决策节奏**问题。

**预算模型**：MC 回合时钟约 **240s**；每次工具往返 **3–10s** → **一回合大约只有 30 次调用**的硬预算。把它当硬预算：**先保证不超时，再谈赢**。

> **"MCP 好慢"的真相**（实测 2026-11-25）：MCP 传输本身 **2–4ms**、控制层 HTTP **13–54ms**；慢的是 ①**LLM 每次工具调用的推理往返 3–10s**（占绝大部分）②**`control_wait_prompt` 按设计阻塞**——要等到"新的、`awaiting=true`"的 prompt 才返回（实测 idle 时 `timeout=5000` 就等满 5006ms），**这是"等下一次询问"，不是卡住**。所以：等决策点用 `wait_prompt(timeout_ms=10000~30000)`，查现状用 `control_prompt`（2–3ms/700B），判掉线用 `control_net`。详见 `MCP-INTERFACE.md` §5.11。

**纪律**：
1. **开打前**按卡组文档把本回合展开线想好；**中途不查卡、不查文档**。
2. 只对**没见过的卡**现查，且**一次批量查完**（`card.py A B C`），不要边打边查。
3. **每回合开头读一次完整 `control_state`**；之后只在 `awaiting` 时「取 `control_actions` → 发动作」，不要反复全量读 `/state`。
4. **机械步骤一次连续做完**：召唤 → 摆位 → 表示形式 → 攻击宣言，别每步停下来思考。
5. **换备阶段同理**：`sidePending` 出现时先把计划想好，**一次性做完**；`side_ok` 一按就定。
6. 判进度用 `control_actions`（新鲜），不要用 `control_wait_prompt` 旧快照（§3.7 BUG-2）。
7. 如果这回合明显打不完：先做能确定收益的动作、及时 `to_ep`/结束战阶，别卡在"最优解"上超时。

**自查**：回合结束看 `/state.timeLeft`（或 `/net.timeLeft`）；若一个回合用了 >20 次工具调用，说明节奏有问题，下一回合收紧。

---

## 4. 状态字段字典（真实字段名）

### 4.1 `GET /state`（顶层）

> **座位坐标（`10:26:12` 起统一；`15:03:45` 修 `mySeat` 来源）**：`ctrl` 一律**服务端座位**、**`isMine == (ctrl == mySeat)`**；`hand[0]`/`monsters[0]` 是**本地索引顺序**，`myPlayer` 恒 0 只是索引视角；guest（`mySeat=1`）时自己的卡 `ctrl=1/isMine=true`、对手 `ctrl=0/isMine=false`；`places[]` 的 `ctrl` 服务端、`ctrlRaw` 本地（响应用 `bit`）。**`mySeat` 对局/换备期间来自 `dInfo.isFirst`**（`isFirst==true ⟺ 服务端座位 0`）——MC 不发 `STOC_TYPE_CHANGE`、launcher `-d/-k` 让 `-c/-j` fallback 失效时，旧版 guest 会错判成 0（`lastChainEvent` 阵营反/`ctrl` 输出 0）；日志 `SEAT resolved seat=.. isFirst=.. selftype=.. launch=..` 可核对（guest 应 `seat=1 isFirst=0`）。判断敌我优先用 `isMine`，别再靠卡名反查。

| 字段 | 含义 | 典型值（未进房 → 对局中） |
|---|---|---|
| `valid` | 快照是否有效 | `false` → `true` |
| `inDuel` | 是否在对局中 | `false` → `true` |
| `started` | 对局是否已开始（`STOC_DUEL_START` 后） | `false` → `true` |
| `turn` | 当前回合数 | `0` → `1..N` |
| `lp` | `[我方,对手]`（`lpOrder:"local"` 保证顺序） | `[8000,8000]` → `[8000,6500]` |
| `phase`/`phaseName` | 阶段号/名 | `-1/UNKNOWN` → `4/MAIN1` |
| `curMsg` | 当前内核消息 id | `0` → `11`（SELECT_IDLECMD）等 |
| `myPlayer`/`mySeat` | `myPlayer`=本地索引视角（恒 0）；`mySeat`=**真实服务端座位**（房主 0 / 客人 1） | `0`/`0`（客机 `0`/`1`） |
| `turnPlayerLocal` | 本地视角的回合玩家 | `-1` → `0`（你）/`1`（对手） |
| `isMyTurn` | 是否轮到你 | `false`/`true` |
| `winPlayer` / `winPlayerLocal` | 原始座位号 / 本地视角（0=你赢/1=对手赢/-1=无） | `-1` → `1`（我们 seat0 时=对手赢） |
| `isWin`/`isLoss`/`isDraw` | 本地视角胜负 | `false`/`false`/`false` → 一真 |
| `winReason`/`winReasonName` | 原始原因/名字 | `-1/UNKNOWN` → `1/LP_ZERO` |
| `match` | 整场 Bo3 结果（见 4.2） | 见下 |
| `chainMode` | 连锁时点（4 态）：`0=all（全部时点）`/`1=avail（全部可用时点）`/`2=ignore（无视所有时点）`/`3=normal（常用时点，**对局默认**）` | `3`（`normal`）→ `1`（`avail`，被策略改过） |
| `seq`/`awaiting` | prompt 序号/是否等你响应 | `0/false` → `5/true` |
| `sidePending`/`tpPending` | 换备/先后攻挂起 | `false`/`false` |
| `deckMain`/`deckExtra` | 卡组张数 | `0` → `40/15` |
| `counts` | `{hand,grave,remove,deck,extra}` 各 `[我,对]` | `{"hand":[5,5],...}` |
| `hand`/`monsters`/`spells`/`grave`/`banished` | 卡明细数组 `[我,对]`（本地索引顺序）；卡 `{code,atk,def,pos,faceup,hidden,ty,lv,name,loc,seq,ctrl,isMine}`——**`ctrl` 服务端座位、`isMine==(ctrl==mySeat)`**（guest `mySeat=1` 时自己卡 `ctrl=1/isMine=true`） | `[[],[]]` → 有卡 |
| `chainDepth`/`chainStack`/`chainCandidates`/`canDecline` | 连锁信息 | `0/[]/[]/true` |
| `ui` | UI 状态（弹窗/窗口） | 见 4.7 |
| `pipeline` | 管线诊断 | 见 4.6 |
| `net` | 网络/重连 | 见 4.5 |
| `resume` | 断线恢复信息或 `null` | `null` |
| `deckError` | 卡组错误详情 | `{local:{set:false,...},server:{...}}` |
| `side` | 换备（见 4.3） | `{available:false,...}` |

> 未在上表逐条列出的诊断/次要字段（`selftype`、`playerType`、`timeLeft`、`retryCount`、`lastRetryAfterMsg`、`retryStreak`、`placeVariant`、`lastMsg:{id,len,hex}`、`errorMsg`/`errorCode`、`uiCleanupCount`、`activeEffects`/`continuousEffects`、`hint`/`lastChainEvent`）含义见 `MCP-INTERFACE.md` §4 与 `CONTROL-API.md` §3.2；它们不是决策必需，排障时有用。

### 4.2 `/state.match`（整场；2026-11-13 版起）

```json
{"game":2,"over":true,
 "games":[{"game":1,"win":true,"winnerSeat":0,"reason":1,"reasonName":"LP_ZERO"},
          {"game":2,"win":true,"winnerSeat":0,"reason":4,"reasonName":"DISCONNECT"}],
 "gamesWonLocal":2,"gamesWonOpp":0,
 "lastWinnerLocal":true,"lastReasonName":"DISCONNECT"}
```

| 字段 | 含义 |
|---|---|
| `game` | 当前第几局（开局前 `0`；G1 中 `1`；G2 中 `2`…） |
| `over` | 整场是否结束（Bo3 到 2 胜） |
| `games[]` | 逐局：`win`(bool 本地视角)、`winnerSeat`(raw 座位 0/1)、`reason`(enum)、`reasonName`(原名) |
| `gamesWonLocal`/`gamesWonOpp` | 大比分 |
| `lastWinnerLocal`/`lastReasonName` | 最后一局本地胜负/原因 |

> `lastWinnerLocal` 在没打完一局时可能为 `null`（真实未开局采样：`"lastWinnerLocal":null,"lastReasonName":null`）。

### 4.3 `/state.side`

| 字段 | 含义 |
|---|---|
| `available` | 客户端支持换备接口（`true`） |
| `pending` | 轮到我换备（`/actions` 有 `side_ok`） |
| `waiting` | 我已确认、等对手（瞬时，0–16ms 常见） |
| `waitingSeen`/`lastWaitMs`/`elapsedMs` | sticky 诊断：是否等过/上次等了多久/当前等待毫秒 |
| `main`/`extra`/`side` | 各池卡 `[{code,name,count}]` |
| `counts`/`pre` | 当前张数/换备前张数（必须保持一致） |
| `limits` | `{mainMin:40,mainMax:60,extraMax:15,sideMax:15}` |
| `error` | 最近一次 `side_ok` 校验错误（如 `counts must match`） |

### 4.4 `/prompt`

| 组 | 字段 |
|---|---|
| 基础 | `seq` `curMsg` `turn` `awaiting` `awaitingSinceMs`（等待已持续毫秒；>45s 有 `PROMPT idle warning`，60s 自动兜底） |
| 可召唤计数 | `summonable` `spsummonable` `msetable` `ssetable` `reposable` `activatable` `attackable` `chains` `chainForced` `lastChain` |
| 选卡 | `selectMin` `selectMax` `selectCancelable` `selectableCount` `selectableCards`（每项含 `i/code/atk/def/lv/position/loc/seq,seqNo,resp,ctrl,isMine`；`14:53:57` 起 `ctrl/isMine` 已修、新增 `resp`）。**`i` 是列表下标（只给 `control_actions` id 用）；响应字节用 `resp`（= `seqNo`，select_seq）：`hex="01"+resp hex`**（如 `resp=9` → `hex="0109"`）。首选 `control_actions` 的 `kind:"select_card"` id，别手拼 hex；**`isAttackTarget`**（`15:18:21` 起：战斗目标窗=true，必须用 `select_card` 按 `atk/def` 选） |
| 宣言 | `announceNumberValues`（仅 `MSG_ANNOUNCE_NUMBER(143)`：可用数值列表，`announce_number` 的候选；响应=数值本身） |
| 表示形式 | `selectablePositions` / `selectablePositionsHex`（仅 `MSG_SELECT_POSITION(19)`：合法 POS 掩码 `0x1` 表攻 / `0x2` 里攻 / `0x4` 表守 / `0x8` 里守 的按位或；`/actions` 按掩码动态生成 position 动作——**当前构建按 label 选、`act_id` 自动编码 POS 值**（`index` 字段自下个 build >17:22:16 起提供）；单 bit 自动应答） |
| 阶段 | `canBp` `canEp` |
| 候选卡 | `summonableCards` `spsummonableCards` `msetableCards` `ssetableCards` `activatableCards` `attackableCards` |
| 连锁 | `chainDepth` `chainStack` `chainingTo` `chainCandidates` `canDecline` `hint` `lastChainEvent`（阵营文本如 `我方发动 [黑洞]…`/`对手发动 […]`；**敌我按 `mySeat` 判定**——服务端 `cc` 与 `mySeat` 比较；`mySeat` 来自 `dInfo.isFirst`，`SEAT resolved seat=.. isFirst=..` 日志可核对） |
| 放置 | `places` `placesMask` `placeCoords`（`"server"`）；`places[].ctrl`=服务端座位、`ctrlRaw`=本地视角（调试），**响应用 `bit`** |
| 先/后攻/换备 | `tpPending` `tpOptions`（`[1,2]`）/ `sidePending` `sideSummary` `sideChooseBy` `sideError` |

### 4.5 `/net`（重连/存活）

| 字段 | 含义 |
|---|---|
| `connected`/`joined` | TCP 已连 / 已进房 |
| `connectState` | 0=未连，其它=连接阶段 |
| `closeReason` | **`none`（正常/未断）**、`eof`（对端 FIN，服务器主动关）、`error`（连接错误）、`stop`/`exit`（我们主动停/退）、`unknown` |
| `alive` | 存活判定（探活/STOC 综合）；**`probe.fails` 达到 `YGO_NET_PROBE_FAIL_MAX` 也不代表 `alive=false`**——`11:31:00` 版起 probe 失败只置 `probe_failed`，判死看被动静默 |
| `state` | `idle` / `healthy` / `probe_failed` / `disconnected` / `confirmed_dead` / `unsupported` |
| `inDuel`/`turn` | 对局中/当前回合 |
| `lastStocAt`/`lastStocName`/`sinceLastStoc` | 最近 STOC 时间/名字/距今 ms（`-1`=没有） |
| `uptimeMs` | 连接存活时长 |
| `probe` | `{enabled,unsupported,lastSentAt,lastReplyAt,rttMs,fails,lastReplyPlayerType,lastReplyText}`；`fails` 达 fail-max 仅影响 `state`（`probe_failed`），**不会**单独触发断线 |
| `lastNetMsg` | `{id,text,ageMs}` 最近一条系统消息（`STOC_CHAT`） |
| **stall（`15:34:59` 起）** | `stallMs`（对局中无入站 STOC 毫秒）、`oppTimeLeft`（对手剩余时间）、`oppClockFresh`（对手倒计时 3s 内刚刷新）。**`stallMs>120000 && oppClockFresh=false` = 对方客户端/服务端卡住** → 离桌重排；日志 `NET STALL since=.. awaiting=.. ourTurn=.. oppClockFresh=.. oppTimeLeft=.. state=..`（`YGO_STALL_WARN_MS` 默认 120000、每 30s） |

> 断线排查优先看 `closeReason` + `lastStocName` + `sinceLastStoc`；`eof` 且 `sinceLastStoc` 很大/很小都可能：小=服务器正在推倒计时后关（AFK 踢），大=链路静默后超时（见 `srvpro-disconnect-research.md`）。

### 4.6 `/state.pipeline`

`analyzeCount` `pumpCount` `msgCount` `seq` `awaiting` `lastStoc` `lastStocName` `sinceLastAnalyzeMs` `sinceLastPumpMs` `retryCount` `lastRetryAfterMsg` `lastNonRetryMsg` `retryStreak` `placeVariant` `autoDismiss` `dismissCount` `recentMsgs`（最近消息 id 轨迹）。

### 4.7 `/ui`

`chainMode`/`chainModeName`（**4 态行为语义**：`0=all` 全部时点、任何时候都给窗口；`1=avail` 全部可用时点、有合法动作就询问；`2=ignore` 无视所有时点、不弹可选窗口自动放弃但强制/必发诱发仍处理；**`3=normal` 常用时点（默认）**、在 avail 基础上再过滤非常用询问、只问 spec/select-trigger 类窗口）、`alwaysChain`/`chainWhenAvail`/`ignoreChain`（原始 bool；normal=全 false）、`desiredChainMode`/`appliedChainMode`/`applyPending`（desired 支持 3）、`uiCleanupCount`、`popupMask`、`popups:{posSelect,options,cardSelect,cmdMenu,message}`、`windows`/`windowsVisible`（可见窗口名）。机制脚注：auto-decline 门 `duelclient.cpp:1886`（all 永不 / avail 仅 `count==0` / normal `count==0||specount==0` / ignore 无条件但 forced 除外）。

### 4.8 `/lobby`、`/chat`、`/msg`、`/actions`

- `/lobby`：`{self,isHost,launchSeat,ready:[我,对],bothReady,playerCount,players,deckMain,statuses}`
- `/chat`：`{chats:[...]}`（最近 50 条；`afk`/`倒计时`/`非法卡组` 等系统消息在此）
- `/msg`：`{id,len,hex}`（最近一条 STOC 原文）
- `/actions`：`{seq,curMsg,awaiting,actions:[{id,kind,label,index?}],sidePending?,tpPending?,reason?}`

## 5. 结果与人话（`control_match` 的 4 种状态 + 原因翻译）

### 5.1 summary 的 4 种状态（真实输出的形态）

| 状态 | summary 示例 |
|---|---|
| 未开局 | `还没有开始对局` |
| 进行中 | `第 2 局进行中；当前大比分 1:0（你领先）` |
| 某局刚结束（局间/换备） | `第 1 局：你赢了，原因 LP_ZERO（对手 LP 归零）；当前大比分 1:0（你领先）` |
| 整场结束（赢） | `比赛结束：你赢了这场 Bo3（2:0）。最后一局原因：对手掉线/失联（DISCONNECT）` |
| 整场结束（输） | `比赛结束：你输了这场 Bo3（0:2）。最后一局原因：你 LP 归零（LP_ZERO）` |
| 平/未知 | `比赛结束：大比分 1:1` |

对应的 `match` 字段就是 `/state.match` 原样透传（`control_state` 里也能看到）。

### 5.2 原因翻译表（赢/输视角不同）

| 原名 | 你赢时 | 你输时 |
|---|---|---|
| `SURRENDER` | 对手投降 | 你投降 |
| `LP_ZERO` | 对手 LP 归零 | 你 LP 归零 |
| `DECK_OUT` | 对手抽卡耗尽 | 你抽卡耗尽 |
| `TIMEOUT` | 对手超时 | 你超时 |
| `DISCONNECT` | 对手掉线/失联 | 你掉线/失联 |
| 其它 | 原样输出 | 原样输出 |

### 5.3 真实场次示例（供 LLM 学习"人话"）

来自真实排位日志（`ranked/logs/loop-20261113-112706/run.log`）：

- `GAME 1 result raw=1 isWin=False reason=LP_ZERO turn=2 lp=0/8000` → 这一局我们输（`winPlayer=1` 是**原始座位号**，不是"你赢"）。
- `GAME 2 result raw=1 isWin=False reason=LP_ZERO turn=4` → Game2 也输；`STOC_DUEL_END` → 整场 0:2：
  `control_match().summary` = `比赛结束：你输了这场 Bo3（0:2）。最后一局原因：你 LP 归零（LP_ZERO）`。
- 来自 `loop-20261111-101707/run.log`：`GAME 1 result raw=0 isWin=True reason=SURRENDER`、`GAME 2 result raw=0 isWin=True reason=DISCONNECT` → 整场 2:0：
  `比赛结束：你赢了这场 Bo3（2:0）。最后一局原因：对手掉线/失联（DISCONNECT）`。

> 铁律：**永远不要**用 `winPlayer` 推整场；用 `isWin/winPlayerLocal` 判当前局，用 `control_match` 判整场。

---

## 6. 计时与节奏（照这个做就不会被踢/不会抢动作）

### 6.1 动作节奏表

> **启动客户端前的硬性配置**：`YGO_NET_DEAD_SILENCE_MS` 用**默认 60000** 即可（最多 120000）；**不要再长期设 600000**（真掉线 10 分钟才发现；probe 误判已修、看门狗 `clockFresh` 已修）。`17:33:31` 版起 `/net` 有 `ourTurn/oppTurn/timeLeft/clockFresh`，客户端 `net.heartbeat` 每 15s 打一条。旧 exe（默认 10s）才需要 600000。`10:25:14` 版另有 EOF guard：`YGO_PROMPT_AUTO_DEFAULT_MS=60000` / `YGO_PROMPT_IDLE_WARN_MS=45000`（默认即推荐值）。
> **时点模式**：`YGO_CHAIN_MODE` 默认 **`normal`**（旧版默认 `avail`）。4 态行为语义——**`all`（全部时点）**=任何时候都给窗口、不管有没有可用动作；**`avail`（全部可用时点）**=只要有合法动作就询问；**`ignore`（无视所有时点）**=不弹可选窗口、自动放弃，但**不会无视强制/必发类诱发效果**；**`normal`（常用时点，默认）**=在 avail 基础上再过滤非常用询问、只问 spec/select-trigger 类窗口。进对局自动应用、之后自愈重设（4 态比较）。机制脚注：auto-decline 门 `duelclient.cpp:1886`（all 永不 / avail 仅 `count==0` / normal `count==0||specount==0` / ignore 无条件但 forced 除外）。
> **切时点**：`/ui?chain=all|avail|ignore|normal` → `desiredChainMode` 立即变；`real` 字段（`chainMode/chainModeName/三 bool`）在 apply 后**下一帧/≤1s** 刷新（`11:04:58` 版修好 guest 空闲 readback 旧值）；`/ui` 与 `/state.chainMode` 应一致，`applyPending=false` 表示已落地。

| 动作 | 建议间隔/超时 | 说明 |
|---|---|---|
| **`STOC_SELECT_TP`（先/后攻）** | **13s 硬上限**（当前版自动 ~2s；人工覆盖 <2s） | 超时服务端直接 `eof`；**最高优先级，收到即答** |
| **prompt 空等** | **90s = 服务端 AFK 踢（`eof`）**；guard 60s（45s warning） | 别硬等；`/prompt.awaitingSinceMs` 可看等待时长；60s 后客户端自动发保守默认 |
| `control_wait_prompt` | `timeout_ms` 20000–30000 | 长轮询；超时正常，重新调用即可（`since` 传上次 seq） |
| `control_actions` → `control_act_id` | **立即**（<1s） | 拿到候选就选、提交；不要 sleep 思考太久 |
| `control_act`（`MSG_SORT_CARD`） | **立即**，hex 裸字节无前缀 | 两张保持原序 = `hex:"0001"`；加前缀会死循环（§3.7.1） |
| `control_state` 轮询 | 2–3s | 监控用；不要 100ms 级轮询 |
| **`control_net`（掉线检查）** | **每 15–30s**（`net.heartbeat` 空闲时每 15s 打一条；连续操作时不打=正常） | 长回合/对手长考/等换备时必查；`alive=false` 或 `state=confirmed_dead/disconnected` 才处理 |
| `/ready` | 每 1–2s，≤30 次 | 直到 `lobby.ready[self]==1` |
| `/start` | 每 2–3s，≤20 次 | 直到 `state.started==true` |
| `/side_swap` 后重试 | 100–300ms | 等 UI 线程落地；读 `/state.side.counts` 确认 |
| `side_ok` 失败重试 | 100–300ms（`retry` 类错误） | `counts must match` 不要重试，先改回张数 |
| `/chat` 轮询 | 1–2s | 抓服务器警告（AFK/倒计时/非法卡组） |
| 整场监控循环 | 3s | `ranked-loop` 的 `Start-Sleep 3` |
| 空房判定 | 35s（可配 `-EmptyRoomSec`） | 进房后 35s 无第二人 → `/leave` |
| 对手静默判定 | 150s（可配 `-SilentAbortSec`） | 无 `awaiting`/无 side/tp 且无进展 → `/leave` |
| stall 判定 | 75s（`-StallSec`） | awaiting 超过 75s 视为卡住，取证 + nudge |
| 单步决策上限 | **<60s（目标 <30s）** | 服务端 AFK ~90s 踢人；踢前有红字警告 |
| 单场预算 | 18 分钟（`-MaxMinutesPerMatch`） | 从 `duel started` 起算（不是排队） |
| 总预算 | 90 分钟（`-MaxTotalMinutes`） | 包含排队时间 |
| **时点（`chainMode`）** | 4 态：`0=all / 1=avail / 2=ignore / 3=normal` | **进对局默认 `normal`**（三按钮全不按，`count==0\|\|specount==0` 自动放弃、只在 spec/select-trigger 窗口问）；`avail` 是旧默认（仅 `count==0` 放弃）；`/ui.chainMode` 可读，`desiredChainMode` 可设 3 |

**`confirmed_dead` 判死阈值**：`/net.state` 变成 `confirmed_dead` 的触发来自 `YGO_NET_DEAD_SILENCE_MS`。**旧 exe 默认 10000ms**：自己回合思考 >10s 会被误判 → 提示管线冻结 → 被踢；**旧 exe 必须设 600000**。**当前版默认 60s，并且我方回合、且 `timeLeft` 在走时不会判死**（日志 `NET ALIVE reason=our-turn-idle`）。**`11:31:00` 版起 `/tip` probe 失败不再单独判死**（旧版 `NET DEAD reason=probe-fails` 是 bug）：失败只 `probe_failed`，日志 `NET probe failed fails=.. (defer to passive silence guard)`，`YGO_NET_PROBE_FAIL_MAX`（默认 5）仅降级/日志；**对手长展开 7–8s 静默不应判死**。

### 6.2 串行 vs 并行

- **必须串行**：`/actions` → `/act_id`（同一 prompt）；`side_swap` → 读 counts → `side_ok`；`/join` → 等 `connected && joined` → `/deck` → `/ready` → `/start`。
- **可以并行**（只读）：`/state`、`/net`、`/ui`、`/chat` 的轮询互不影响。
- **不要并行**：同时多个 `/act_id`（重复响应 → `MSG_RETRY`）；同时跑 `policy-semantic.mjs` 和 LLM（抢动作）。

### 6.3 LLM 调用预算建议

- 一个 turn 内最多 1 次 `control_wait_prompt` + 1 次 `control_actions` + 1 次 `control_act_id`（≈3 次工具调用）。
- 超过 10 秒还没决定 → 选安全动作（`to_bp`/`to_ep`/`decline`/第一个合法候选），**不要**让客户端空等 > 60s。
- 每局结束/换备/整场结束各调一次 `control_match`，不要每 turn 调。

---

## 7. 完整实战脚本示例

### 7.1 从"拿到房"到"3/3 完成"（伪代码，MCP 工具名）

```text
# 0) 环境检查（可选）
control_health()                       # {"ok":true,"started":true}
control_state()                        # inDuel=false, match.game=0

for n in 1..3:                         # 3 场 Bo3
  # 1) 排队拿房（外部脚本）
  room = GET /room  via bridge/get-room.mjs   # 长轮询；429/409 按 §3.1 处理
  #   → {address, port, password, stale}
  if room.stale: sleep 20s; continue queue
  # 2) 进房
  control_join({ip:room.address, port:room.port, pass:room.password})
  wait_until /net.connected && /net.joined   (4 轮，每 2s)
  # 3) 选卡组
  control_deck({name:"BlackwingHT2S"})
  wait_until /state.deckMain >= 40
  # 4) 准备
  repeat until /lobby.ready[/state.mySeat]==1 (1-2s，≤30 次):
      control_ready()
  # 5) 开始（反复发）
  repeat until /state.started==true (2-3s，≤20 次):
      control_start()
  # 6) 对局主循环
  lastSeq = 0
  loop:
      p = control_wait_prompt({since:lastSeq, timeout_ms:25000})
      if !p.awaiting: continue
      s = control_state()
      if s.match.over: break                      # 整场已结束
      a = control_actions()
      if !a.awaiting || a.actions.empty: continue
      if prompt.tpPending:  id = pick_tp(a)       # 0=先攻 1=后攻
      elif sidePending:     id = 0                # side_ok
      else:                 id = pick_by_kind(a)  # 见 §3.7
      control_act_id({id})
      lastSeq = a.seq
      if s.inDuel == false and s.match.games.length > lastGameCount:
          report control_match()                  # 每局结束报一次
  # 7) 整场结束
  while /state.lastStocName != "STOC_DUEL_END" and !/state.match.over:
      sleep 2s; monitor loop (see §6.1)
  m = control_match()                              # {"match":..., "summary":"比赛结束：..."}
  POST /leave
  kill client; re-queue for next match
```

### 7.2 真实 run 时间线（`ranked/logs/loop-20261113-112706/run.log`）

```
[11:27:07] resume consecutive streak 1/3
[11:27:08] client up after 1s (procs=1) health={"ok":true,"started":true}
[11:37:08] queue attempt 1 failed raw=[... match long-poll timeout ...]   ← 排队 10 分钟没房（长轮询正常超时）
[11:47:54] queue attempt 2 failed raw=[... match long-poll timeout ...]
[11:58:39] queue attempt 3 failed raw=[... match long-poll timeout ...]
[12:05:53] room tiramisu.moenext.com:8911                                  ← 配到房
[12:05:53] join attempt 1 -> {"ok":true,"queued":true}
[12:05:55] join confirmed (connected+joined)                              ← 进房成功
[12:05:57] room is empty, waiting up to 35s for an opponent
[12:06:00] deck -> {"ok":true,"queued":true}                              ← 选卡组
[12:06:06] lobby ready=1,1 self=0 bothReady=True
[12:06:08] start: HS_START #1 (bothReady=True players=2)                 ← 反复 start
[12:06:13] start: HS_START #2
[12:06:17] start: HS_START #3
[12:06:17] lobby ready=1,1 self=0 bothReady=True
[12:06:17] duel started                                                    ← /state.started=true
[12:10:05] GAME 1 result raw=1 isWin=False reason=LP_ZERO turn=2 lp=0/8000
[12:10:08] self answered side_ok id=0 -> {"ok":true,"queued":true,"kind":"side_ok"}
[12:10:37] self answered tp id=0 -> {"ok":true,"queued":true,"kind":"tp","index":1}
[12:17:11] GAME 2 result raw=1 isWin=False reason=LP_ZERO turn=4
[12:17:11] STOC_DUEL_END -> match over                                  ← 整场结束
[12:17:14] MATCH 1 COMPLETE (2/3 consecutive bo3 done, games=2)
...
[12:37:59] MATCH 2 COMPLETE (3/3 consecutive bo3 done, games=2)
```

（这段里 `raw=1` 是原始座位号 → `isWin=False`；要报给人看必须用 `control_match`。）

### 7.3 最简 LAN 自测序列（不用 MC 匹配）

```
# 房主
set YGO_NET_DEAD_SILENCE_MS=600000
YGO_CONTROL_PORT=7788 YGO_TP=1 YGO_SIDE_AUTO=1 .\YGOPro.exe -c -h 127.0.0.1 -p 7911 -n HostA -d BlackwingHT2S -k
# 客机
set YGO_NET_DEAD_SILENCE_MS=600000
YGO_CONTROL_PORT=7789 YGO_TP=2 YGO_SIDE_AUTO=1 .\YGOPro.exe -h 127.0.0.1 -p 7911 -n GuestB -d BlackwingHT2S -k
# 双方 /ready → 房主 /start（反复）→ 对局 → side → Game2/3 → STOC_DUEL_END
```

> 排位脚本（`ranked-loop.ps1`）启动客户端前也必须设 `YGO_NET_DEAD_SILENCE_MS=600000`（旧 exe 默认 10s 会误判 `confirmed_dead`）。
> 时点：`YGO_CHAIN_MODE` **默认 `normal`**（三按钮全不按）；想要"每窗口都问/完全不问"分别设 `all`/`ignore`，`avail` 是旧默认（仅 `count==0` 放弃）。

### 7.4 验证/复现工具清单（`bridge/` 下，2026-11-16 新增）

| 工具 | 用途 | 产出/证据 |
|---|---|---|
| `verify-battle-target-monster.ps1` + `.mjs` | 确定性验证"攻击对手场上怪兽并选目标"（`battle-test` vs `battle-test-low`，提交 `hex=0100`） | `ranked/logs/battle-target-monster-<stamp>/`、`ranked/logs/battle-target-monster-validation.md` |
| `verify-probe-fails.ps1` | 验证 `/tip` probe 超时只降级不判死（`-Mode probe|passive`） | `ranked/logs/probe-fails-<mode>-<stamp>/`、`ranked/logs/probe-fails-validation.md` |
| `probe-fails-probe.mjs` | probe 验证的驱动：到指定侧"对手回合无 prompt"时静默 N 秒并采样 | 同上 |
| `verify-eof-guard.ps1` | EOF guard 验证（`-Mode positive|fast|negative`，可配 `-AutoDefaultMs/-WarnMs/-IdleSec`） | `ranked/logs/eof-guard-<mode>-<stamp>/`、`ranked/logs/eof-guard-validation.md` |
| `eof-guard-probe.mjs` | EOF guard 驱动：`--mode idle` 按住 prompt N 秒不答，采样 `/prompt`+`/state` | 同上 |
| `battle-test.ydk` / `battle-test-low.ydk`（`mycard-bot/game/deck/`） | 攻击目标验证专用卡组（ATK 1900–2000 / 1500，4 星通常怪） | — |

> 这些脚本/卡组由 lead 统一提交到 repo；本表只做索引。跑之前确认 `0 YGOPro / 0 node`，别和排位客户端抢 7788/7789/7911。

---

## 8. 排错表（症状 → 原因 → 检查 → 处理）

| 症状 | 可能原因 | 检查（命令/字段/日志） | 处理 |
|---|---|---|---|
| **对局结束后 `inDuel/started` 不清**（`match.over=true` 但状态还挂着） | 旧版 control 模式卡在 `actionSignal.Wait()`，复位执行不到（BUG-9） | `/state.inDuel`,`/state.started`,`/state.deadGame`,`/net.deadGame` | **升级客户端**（新 build 起自动复位，`/leave` 也会复位）；旧版临时用 `net.deadGame`（或 `inDuel && !joined`）判死局后重启 |
| **对手掉线后 `/leave` 无效**（返回 ok 但 `inDuel` 不变） | 旧版 socket 断后 `closeDoneSignal.Wait()` 阻塞，复位执行不到（BUG-6） | `/net.joined`,`/net.closeReason`,`/net.deadGame`,`/state.deadGame` | **升级客户端**；旧版 `deadGame` 判死局后重启客户端；新 build `/leave` 一进 handler 就先复位 |
| **想看过滤详情/为什么某窗口被挡** | 策略库 `shadow`/`active` 判定 | `control_filter_stats`（模式/计数/`loadErrors`）+ `bridge/logs/filter/decisions-*.jsonl` | 看 `decision.ask/reason/results[]`；调 `strategies/config.json`；不确定改回 `mode:"shadow"`（见 `STRATEGIES.md`） |
| `control_wait_prompt` 一直超时 | 还没开局/对手回合 | `/state.turn`,`/state.awaiting`,`/lobby.bothReady` | 等到 `awaiting=true`；别硬发动作 |
| `wait_prompt` 立即返回、`seq` 不变 | 唤醒条件含 `!awaiting` | `/state.pipeline.awaiting` | 过滤 `awaiting && seq>lastSeq` |
| 动作后无进展、`retryStreak` 涨 | 非法/重复响应 | `/state.retryCount`,`retryStreak`,`curMsg` | 停手 → 重新 `/actions`，只按真实 kind 选 |
| 整场 `winPlayer` 仍是上局结果 | 旧客户端未重置 | `/state.match.game` 是否递增；日志 `DUEL_START reset` | 升级客户端（19:05:42+）；policy 用 `isWin` |
| ready 发了但 `lobby.ready` 不变 | 卡组未加载/界面未到 | `/state.deckMain`,`/lobby`,日志 `ready: clicking HP_READY` | 先 `/deck`，再重试 ready |
| 双方 ready 但 `started=false` | start latch / 没发 HS_START | `/state.started`,`/lobby.launchSeat`；日志 `STOC_DUEL_START` | 反复 `/start`（≤20 次，2–3s） |
| **开局 `tpPending` 出现后突然 `eof`** | **TP 超过 13s 未答**（服务端踢） | 日志 `PROMPT publish seq=.. msg=TP` 后无 `TP choice`；`/net.closeReason=eof` | **TP 收到即答**（当前版自动 2s 内答后攻 `res=2`；人工覆盖 <2s） |
| **`eof` 前有 `PROMPT publish`、~88s 无 `SEND RESPONSE`** | **未答 AFK**（MC 排位 ~90s 踢；LAN srvpro 是 180s `TIMEOUT` 判负） | 日志 `PROMPT publish seq=.. msg=..` 后长时间无 `SEND RESPONSE`；`/prompt.awaitingSinceMs` 接近/超过 60s；`/net.closeReason=eof` | `10:25:14` 版 guard 默认 60s 自动兜底（`PROMPT auto-default ...`）；`0`=关（不建议）；LLM 侧 60s 内必答 |
| **`/net.state=="confirmed_dead"`、提示管线冻结** | 旧 exe 默认 10s 静默误判；当前版默认 60s 且我方回合不判死 | `/net.state`,`/net.probe`,`/state.pipeline`；日志 `NET ALIVE reason=our-turn-idle` | 旧 exe 启动时设 `YGO_NET_DEAD_SILENCE_MS=600000`；当前版无需额外设置 |
| **`sort`/排序反复同一条 prompt、`retryStreak` 涨** | 响应带了长度前缀（非裸字节） | `/state.curMsg` 不变、`MSG_RETRY`；`/state.pipeline.recentMsgs` | 改用 `control_act({seq, hex:"0001"})`（裸位序、无前缀），见 §3.7.1；当前版已实机验证（`hex=000102`） |
| **`curMsg=143` 卡住、`awaiting=false`** | 旧版 announce prompt 未发布 | `/state.curMsg==143`、`/prompt.awaiting`；旧版日志无 announce prompt | 升级到 `20:11:00+`（`kPromptMsgs` 已含 ANNOUNCE_*）；用 `/actions` 的 `announce_number`（数值本身）或其 `announce_race/attrib/card`，见 §3.7.3 |
| **多怪兽攻击目标选不了、`curMsg` 15↔10 反复** | **旧 exe** 战斗目标 bug（19:05:42 版已修复） | `/state.curMsg` 交替、攻击不结算 | 当前版正常选目标；旧 exe 降级：直接攻击 / `to_m2` / `end_battle` / `to_ep` |
| **攻击目标窗只有一条动作 / 总是打第一只 / 选完不结算** | **旧版 `/actions` 缺陷（≤11:31:00）**：只有一条 `select`（永远 `selectable[0]`） | `/prompt.isAttackTarget`、`/actions` 是否出现多条 `select_card`、日志 `SELECT picked=` | 升级到 `15:18:21+`；新版用 `select_card` 显式选（`id` 按 atk/def） |
| **从对手视角看到我方 `BATTLE_START` 后 `timeLeft` 冻结** | 更可能是**对方客户端卡住/掉线**，不是我们的选目标 bug | 我方日志：`SEND RESPONSE realMsg=15 ... hex=0100`、`retry15=0`、`msg110`、LP 正常下降；对方 `/net`/决策是否在走 | 我方已确定性实测攻击怪兽 PASS（`hex=0100`/`retry15=0`/`eof=0`，`battle-target-monster-20261116-114129`）；先查对方，必要时重排 |
| 进房后立刻被踢 | 密码错/房已关/被顶号 | `/net.closeReason`,`/chat`,`/state.errorMsg` | 重新排队；不要重复 join 同一房 |
| 进房后 lobby 只有 `{pos:1,ready:true}` | ghost room（旧连接残留） | `/lobby.players`、`/net.uptimeMs` | `/leave` 重排；不要直连 arena 服“清理” |
| 结算后卡住不动 | replay 保存对话框 | 日志 `STOC_REPLAY`；`/ui.popups` | 新客户端自动跳过（`replay: dialog skipped`）；旧客户端加 `YGO_SUPPRESS_MODALS` |
| **`NET probe timeout fails=1/2` → `NET DEAD reason=probe-fails` → `disconnected error`** | **旧版 bug**：probe 独立 2 次阈值，对手长展开 ~7.5s 静默被误踢（`11:31:00` 起已修） | 日志 `NET probe timeout fails=.. sinceStoc=.. ourTurn=.. awaiting=..`；`/net.state=probe_failed` | 升级 `11:31:00+`；旧版临时 `YGO_NET_PROBE=0` 规避；新版失败只降级、等被动静默 |
| **`NET probe deferred (reason=our-turn/awaiting/busy/silence ...)`** | 新版正常行为（probe 让位于守卫，不判死） | `/net.probe.fails`、`/net.alive`（仍 true） | 不用处理，继续对局 |
| 中途 `eof`、`sinceLastStoc` 很小 | 服务端 AFK 踢（~90s） | `/chat` 是否有 afk/倒计时警告；决策耗时 | 决策压到 <60s；无解则 surrender 干净结束 |
| 中途 `eof`、`sinceLastStoc` 很大 | 链路静默/掉线 | `/net.probe.fails`,`/chat` | 判失联，重排/重连 |
| **"怎么知道掉线了？"（主动/定时检查）** | 长回合/对手长考时被动判死可能被 `clockRunning` 过期豁免（`17:33:31` 版已修：`clockFresh` 3s 内刷新才算） | **每 15–30s `control_net`**：`alive`、`state`（`healthy/idle/probe_failed/confirmed_dead/disconnected`）、`closeReason`、`sinceLastStoc`、`probe.fails`、`ourTurn/oppTurn/timeLeft/clockFresh`；客户端 `net.heartbeat` 每 15s 一条 | 只有 `alive=false` 或 `state=confirmed_dead/disconnected` 才中止/重排；`probe_failed`/`sinceLastStoc` 增长但 `alive=true` 属长考，继续等 |
| **对手/服务端卡住（不是掉线、也不是长考）** | `stallMs>120000 && oppClockFresh=false`（`15:34:59` 起可查；**以 `oppClockFresh` 为准，stallMs 单看可能自然增长**） | `/net.stallMs`、`/net.oppClockFresh`、`/net.oppTimeLeft`；日志 `NET STALL since=.. oppClockFresh=..`（`YGO_STALL_WARN_MS` 默认 120000/30s） | **`control_leave` 离桌重排（优先于 surrender：surrender 要等结算，leave 立即释放）**；不要等、也别误判成自己掉线 |
| 排队永远拿不到房 | athletic 无人（深夜）/API 故障 | `authUser` 200、`/ygopro/match/stats/athletic` | 等到白天/换 arena 验证；见 `match-queue-research.md` |
| `cancel=1` 后仍排队 | 服务端不认 cancel | — | 取消 = abort 请求；不要依赖参数 |
| Node fetch 报 `HeadersTimeout` | 长轮询超默认头超时 | 脚本超时配置 | 用脚本自带超时重试；不是服务端错误 |
| 客户端启动即退 | 缺 cards.cdb/工作目录错 | `error.log`、`control_crash.log` | cwd 用 `mycard-bot/game`（有 cards.cdb） |
| 卡组被拒（DECKERROR） | lflist 不符/卡数不对 | `/state.deckError`、`STOC_ERROR_MSG msg=2` | 换合法卡组（BlackwingHT2S） |
| 换备 `counts must match` | 换牌改变了张数 | `/state.side.counts` vs `pre`/`limits` | 只换不增减（换出=换入） |
| 换备卡在 `waiting` | 对手未确认 | `side.waitingSeen`,`/net.alive` | 等；对手失联则重排 |
| TP 没出现但直接开局 | 客户端自动应答（`YGO_TP`） | `/prompt.tpPending` | 正常；LLM 驱动时不要设 `YGO_TP` |
| `NOPROMPT 180s` | 管线卡住/对手静默 | 当时 dump 的 state/net/ui/prompt | 看 `pipeline.recentMsgs`；必要时 `/leave` |
| 连续输但打完 | 策略保守（非流程） | `control_match`、`/state.match.games` | 改策略，不是修链路 |

---

## 9. 已知限制（如实）

1. **排位 LP_ZERO 结算不触发 replay 保存框**：`STOC_REPLAY` 跳过路径已 LAN 实机验证（双方各 2 次 `replay: dialog skipped`、`replay-save=0`、`stoc=23 stall=0`），但排位自然结算暂未遇到该路径（不影响稳定性）。
2. **胜率依赖策略**：管线能完整打完；输局主要是策略保守（大量 `decline`/`to_bp`/`end`），不是卡死。
3. **MC 匹配 API 夜间可能无人/不可用**：`/ygopro/match` 是长轮询，深夜 athletic 队列空时表现为"一直超时"，不是队列卡死（见 `match-queue-research.md`）。
4. **单账号限制**：排位只用 `1173810`（`MC_ACCOUNT_ID` 锁定）；不要多开排队（同 IP >5 会被 `too_much_connection` 踢）。
5. **LAN 不支持中途续局**：仅线上支持受控掉线重连（~13s 回同房）。
6. **深链未实测**：真实对局只验证到 `chainDepth=1`；`depth>=2` 按语义推演。
7. **UI 注入非 100%**：`place`/`attack` 偶发点击失效会直连回退（`UI fallback`，残余 5%~11%）。
8. **策略与 LLM 不可同时跑**：会互相抢动作；二选一。
9. **离桌用 `control_leave`**（`POST /leave`）：干净回主菜单、立即释放本桌；**卡住时优先于 `control_surrender`**（surrender 要按规则结算完，leave 立即释放）。判定：`stallMs>120000 && oppClockFresh=false`（对方卡住）或确认无法继续。
10. **指纹/构建**：本文档对应 `2026-11-17 15:18:21 / 6,329,344 B`；更旧 exe 缺 `/state.match`/side/announce/`awaitingSinceMs`/`select_card` 等，`control_match` 会降级（`fallback:true`）。
11. **多怪兽攻击目标——已修复（19:05:42 起，20:11:00 含；15:18:21 起可逐卡选）**：旧 exe 在 `MSG_SELECT_BATTLECMD` 的攻击目标选择会被内核拒绝（`curMsg` 15↔10 反复、攻击消耗不结算）；当前版已修复（LAN 实机 PASS）。**`15:18:21` 起 `select_card` 可按 `atk/def` 选具体目标；`select_auto` 仍等价旧"永远第一只"（只作多选兜底）**。旧 exe 仍降级：直接攻击/`to_m2`/`end_battle`/`to_ep`（见 §3.7.2）。
12. **TP 自动应答（19:05:42 版起）**：控制驱动下默认 ~2s 自动答**后攻（`res=2`）**（`YGO_TP_AUTO`/`YGO_TP_AUTO_RES`，`YGO_TP_AUTO_RES=1` 可改先攻）；要人工覆盖必须 2s 内，13s 是服务端硬上限（见 §3.6 / §0.1）。
13. **`MSG_SORT_CARD`——已实机验证（20:11:00 版）**：裸位序字节无前缀（`realMsg=25 len=3 hex=000102`），改直连字节、不再 UI fallback（`UI skip sort -> direct bytes`）。
14. **announce 140–143——已修复（20:11:00 版），已实机验证**：见 §3.7.3。
15. **判死阈值**：当前版默认 60s + 我方回合/倒计时/awaiting/busy 不判死（`NET ALIVE reason=our-turn-idle`）；旧 exe 仍是 10s，必须设 `YGO_NET_DEAD_SILENCE_MS=600000`。
16. **prompt 空等 ~90s 会被 MC 排位按 AFK `eof` 踢；LAN srvpro 不踢 eof，而是 180s `TIMEOUT` 判负**（证据 `ranked/logs/eof-guard-validation.md`、`control-23776.log`）。`10:25:14` 版 guard 默认 60s 兜底（`YGO_PROMPT_AUTO_DEFAULT_MS`），`/prompt.awaitingSinceMs` 可看等待时长；别依赖兜底。
17. **probe（`/tip`）误判——已修复（11:31:00 版）**：旧版 probe 2 次超时即 `NET DEAD reason=probe-fails` + 断线（对手长展开 7.5s 静默被误踢）；新版只降级 `probe_failed`（`YGO_NET_PROBE_FAIL_MAX=5` 仅日志/降级），判死走被动静默。**服务端自身断线无法预防**（该限制保留）。
18. **掉线检测**：`17:33:31` 版起看门狗已修（`g_timeLeftTick` + `clockRunning = ourTurn && clockFresh<3s`、`effSilence=max(env, oppTurn?60000)`、`/net` 有 `ourTurn/oppTurn/timeLeft/clockFresh`）；_旧版_ 的过期 `g_timeLeft` 会让豁免永远成立（`NET ALIVE reason=our-turn-idle timeLeft=240` 一直 ALIVE）。**仍建议每 15–30s 调 `control_net` 自查**：`idle-no-packet`=被动静默判死、`disconnected`=socket 断、`probe_failed` 单独出现不是断线。`YGO_NET_DEAD_SILENCE_MS` 用默认 **60000**（最多 120000），**不要 600000**。`net.heartbeat` 只在**空闲（`since>10s`）时每 15s** 打一条，连续操作/有包时不打——不是故障；要"无条件定时心跳"需后续版本。
19. **卡死诊断（`15:34:59` 起）**：`/net.stallMs`（无入站毫秒）、`oppTimeLeft`、`oppClockFresh`；`stallMs>120000 && oppClockFresh=false` = **对方客户端/服务端卡住** → **`control_leave` 离桌重排（优先于 surrender）**（不是我们掉线、也不是对手长考）。`NET STALL` 日志 `YGO_STALL_WARN_MS` 默认 120000、每 30s，仅诊断不影响判死。**判读以 `oppClockFresh` 为准**，`stallMs` 单独增长可能只是对手回合 `TIME_LIMIT` 没推给我们。真实排位现场已复现（16:05:19 后 60s `NET DEAD idle-no-packet` + 120s `NET STALL oppClockFresh=0`、socket 未断；见 `RANKED-REPORT.md` §16）。

---

## 附录 A：文档索引

| 文档 | 用途 |
|---|---|
| **本文件 `PLAYBOOK-FULL.md`** | **权威操作手册（零歧义全流程）** |
| [`MATCH-PLAYBOOK.md`](MATCH-PLAYBOOK.md) | 精简版（agent 快速参考） |
| [`MCP-INTERFACE.md`](MCP-INTERFACE.md) | 字段/工具权威契约 |
| [`RANKED-REPORT.md`](RANKED-REPORT.md) | 排位实战记录与踩坑 |
| [`RECONNECT-DESIGN.md`](RECONNECT-DESIGN.md) / [`reconnect-lab.md`](reconnect-lab.md) | 掉线重连设计/实测 |
| [`net-probe.md`](net-probe.md) | `/net` 时间线与探活 |
| `match-queue-research.md`（`ranked/logs/`） | MC 匹配队列/长轮询研究 |
| `srvpro-disconnect-research.md`（`ranked/logs/`） | 服务端断连原因研究 |

## 附录 B：本手册示例的真实采样来源

- `/state` 未进房真实采样：`ranked/logs/playbook-samples/state.json`（含 `match:{game:0,over:false,games:[],...}`、`side.limits`、`net.closeReason:"none"`）
- `/prompt`、`/lobby`、`/net`、`/ui`、`/actions`、`/chat` 采样：`ranked/logs/playbook-samples/*.json`
- 真实排位时间线：`ranked/logs/loop-20261113-112706/run.log`
- LAN `/state.match` 验收：`ranked/logs/match-state-20261113-145150/`、`ranked/logs/lan-match-state-validation.md`
- 断连/队列研究：`ranked/logs/srvpro-disconnect-research.md`、`ranked/logs/match-queue-research.md`


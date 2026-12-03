# 线上排位实战报告（RANKED REPORT）

> 记录 2026-11-07 在 MC 排位服上的真机验证与当日修复。目标读者：维护这套 MCP 桥接的工程师 / AI。
> 相关文档：[`MCP-INTERFACE.md`](MCP-INTERFACE.md)（接口权威）、[`RECONNECT-DESIGN.md`](RECONNECT-DESIGN.md)（重连设计）、
> [`reconnect-lab.md`](reconnect-lab.md)（掉线重连实测）、[`net-probe.md`](net-probe.md)（探活/journal）。

---

## 1. 结论摘要

1. **排位可以完整打完**：客户端能拿房 → 进房 → 选卡组 → 准备 → 开局 → 打到自己/对手 LP 归零并自然结算（多局验证，见 §5）。
2. **胜率仍然偏低**：当前是**策略强度问题，不是管线问题**——对局能推进、能发动手坑/陷阱、能正常判负；输的局多为资源交换和斩杀能力不足（policy 只会 `decline`/`to_bp`/`end` 等保守动作）。
3. **掉线重连受控验证成功**：主动 drop 后约 **13s** 回到同一房间继续对局（同房号/同密码），journal 恢复 `pendingPrompt`/`resume`；LAN 服务端不支持中途续局（见 §6）。

---

## 2. 环境与版本

| 项 | 值 |
| --- | --- |
| 客户端 exe | `mycard-client/bin/release/x64/YGOPro.exe` —— **2026-11-07 13:05:40 / 6,288,896 B**（MCP 新字段以此版为准） |
| 控制端口 | host `7788` / guest `7789` |
| 账号约束 | 仅使用 **1173810**（`MC_ACCOUNT_ID` 锁定；见 `bridge/ranked-play.ps1:2` 注释与 `:52` 的环境变量设置） |
| 排位服务器 | `tiramisu.moenext.com:8911`（日志 `room: tiramisu.moenext.com:8911 ... id=1173810`） |
| 卡组 | `mycard-bot/game/deck/Blackwing.ydk`（合法）；`BlackwingHT2.ydk`（合法，含手坑）；`BlackwingHT.ydk`（**非法**，见 §4.3） |
| 故障注入工具 | `bridge/netfault.mjs`（LAN 代理 7912→7911，控制口 7913） |

> 旧版客户端（2026-11-06 22:23:28 / 6,275,584 B 及更早）**没有** `/state.deckError`、
> `/state.isWin/isLoss/isDraw`、`/state.pipeline.recentMsgs`、`CHAIN raw` 等字段/日志；排位复现请用上表版本。

---

## 3. 排位完整流程（可复用的操作链）

| 步骤 | 操作 | 客户端日志关键字（已验证存在） |
| --- | --- | --- |
| 1. 拿房 | runner 用锁定账号排队；`bridge/ranked-play.ps1` 设置 `$env:MC_ACCOUNT_ID=1173810`，输出 `room: tiramisu.moenext.com:8911 ... id=1173810`（房间信息也落盘到 `ranked/logs/rc-room.json`） | `=== ranked play <stamp> account=1173810 deck=... play=False`；`room: ...` |
| 2. 进房 | `GET /join?ip=<host>&port=<port>&pass=<pass>`（**不要用 `-j`**：`-j` 会忽略 `-p` 直连 7911） | `join -> {"ok":true,"queued":true}`；`join: startClient ip=0x...`；`NET connected`/`NET joined room` |
| 3. 加载卡组 | `GET /deck?name=<Deck>`：加载 `.ydk`（sections）**并在准备界面下拉框 `cbDeckSelect` 中真正选中**（`SyncDeckCombo`） | `deck: sections load <Deck> main=40 ...`；`deck: load '<Deck>' ok=1 main=40`；**`deck: select combo name=<Deck> cat=<C> deck=<I> -> confirmed`** |
| 4. 准备 | `GET /ready`：准备窗口存在时**通过 UI 注入点真的点 `btnHostPrepReady`**（`BUTTON_HP_READY`，与真人同一 handler：`LoadCurrentDeck`→`UpdateDeck`→`CTOS_HS_READY`） | `ready: enter (connected=1)`；`ready: clicking HP_READY via UI (cat=.. deck=..)` |
| 5. 开局 | 房主 `GET /start` | `start: sending HS_START`；runner 侧 `DUEL STARTED` |
| 6. 决策循环 | MCP：`/wait_prompt` → `/actions` → `/act_id`；策略写日志 | `/state.pipeline` 的 `seq/curMsg/awaiting`；`PROMPT publish seq=.. msg=.. turn=..`；`CHAIN raw selecting=.. count=.. specount=.. len=..` |
| 7. 结算 | 胜负由内核 `MSG_WIN` 决定 | `MSG_WIN player=<raw> localPlayer=<0/1/-1> reason=..(..) isWin=.. isDraw=..`；`/state.isWin`；策略日志 `GAME OVER isWin=false reason=LP_ZERO ...` |

---

## 4. 当日修复清单（现象 → 根因 → 修复 → 证据）

### 4.1 `SendResponse` 未通知控制层 → 空 chain prompt 反复发布 → 空候选连锁循环

- **现象**：排位里 `chainsTaken=0` 而 `chainsDeclined=94`；`CHAIN raw count=0` 的 `MSG_SELECT_CHAIN` 被反复发布，策略不断 `decline`，服务端持续回同样空候选 prompt（同一秒多次）。
- **根因**：客户端对 `count==0` 的 `MSG_SELECT_CHAIN` 会**自己** `SetResponseI(-1)+SendResponse()` 自动放弃（`duelclient.cpp`），但控制层仍把 `curMsg=16` 当 prompt 发布；策略再发一次 `-1`，被服务端当下一轮响应 → 循环。同时 `SendResponse()` 走 `SendBufferToServer()`，它**没有**调用 `OnCtosPacket`，导致"客户端是否已自动答"的检测恒为 false。
- **修复**：
  1. `duelclient.h` `SendBufferToServer()` 增加 `Control::OnCtosPacket(proto)`；
  2. `OnAnalyzeEnd` 计算 `autoHandled = (CTOS 计数增长) || (curMsg==MSG_SELECT_CHAIN && rawCount==0 && specount!=0x7f)`，已自动答的 prompt **不发布**（日志 `PROMPT skip auto-handled`）；
  3. 新增原始报文日志 `CHAIN raw selecting=%d count=%d specount=%d len=%zu` 与候选诊断 `CHAIN analyze ... rawCount=.. autoHandled=.. hand=[..] handTraps=..`、`CHAIN publish seq=.. depth=.. cands=.. (fromAnalyze=..)`。
- **证据**：修复后同卡组排位局 `chainsTaken=4`、`chainsDeclined=8`（此前 0/94）；`rawCount=1` 时 `activatable=1` → `CHAIN publish cands=1 (fromAnalyze=1)`；`rawCount=0` 的 86 条全部 `autoHandled=1` → `PROMPT skip auto-handled`。见 `ranked/logs/ranked-play-20261107-130559.log` 与同目录 evidence 里的 `diag-client-log-tail.txt`。

### 4.2 准备界面没选卡组 / 没点 `HP_READY` → `did NOT start`

- **现象**：连续多局 `duel did NOT start`（`ready` 返回 ok 但 `started` 一直 false，`/state.curMsg=0`）。
- **根因**：旧 `/deck` 只把 `.ydk` 加载进内存（`LoadDeckBySections`），**没有在准备界面 `cbDeckSelect` 里选中目标卡组**；旧 `/ready` 直接 `SendUpdateDeck + CTOS_HS_READY`，跳过真人 `BUTTON_HP_READY` handler 里的 `LoadCurrentDeck(catIdx, catText, deckText)`，排位服看到的仍是旧/非法卡组。
- **修复**：
  - `/deck` 新增 `SyncDeckCombo(name)`：遍历 `cbCategorySelect` → `RefreshCategoryDeck` → 在 `cbDeckSelect` 精确匹配名字 → `setSelected(i)`；
  - `/ready` 若 `btnHostPrepReady` 可见：先 `SyncDeckCombo`，再**通过 UI 注入点点击 `btnHostPrepReady`**（与真人同一 handler）。
- **证据**：修复后日志出现 `deck: select combo name=BlackwingHT2 cat=0 deck=7 -> confirmed` + `ready: clicking HP_READY via UI (cat=2 deck=7)`，随后正常进入对局（`ranked-play-20261107-124218.log` 起，打满 10 分钟 `trapsSet=2 trapsActivated=1 chainsTaken=1`）。

### 4.3 卡组非法（lflist 超限）→ `BlackwingHT` 不可用

- **现象**：`BlackwingHT` 起局失败；`BlackwingHT2` 正常。
- **根因**：`mycard-bot/game/lflist.conf` 中 **14558127（灰流丽）=2、23434538（增殖的G）=1**；`BlackwingHT.ydk` 中两者各放了 **3 张** → 违反限制卡表。`BlackwingHT2.ydk` 改为 灰流丽×2、G×1，并保留 效遮 97268402×2、小丑与锁鸟 94145021×1（该表下 1 张合法）。
- **修复**：改用合法卡组 `BlackwingHT2.ydk`（以及基础 `Blackwing.ydk`）。
- **证据**：`mycard-bot/game/deck/BlackwingHT.ydk` / `BlackwingHT2.ydk` 内容对比；`mycard-bot/game/lflist.conf` 的上述行；起局日志 `deck: load 'BlackwingHT2' ok=1 main=40`。

### 4.4 卡组非法警告弹窗阻塞 → 抑制 + 结构化暴露

- **现象**：服务端 `STOC_ERROR_MSG / ERRMSG_DECKERROR` 会弹原生消息框；自动化无人点 OK，准备流程被卡住。
- **修复**：`duelclient.cpp` 的 `DECKERROR` / `SIDEERROR` / `VERERROR` 分支改为 `Control::OnDeckError(type,code,text)` + `Control::NotifyUserText(...)`；`YGO_SUPPRESS_MODALS=1` 时只记日志（`NETMSG suppressed tag=deck-error|side-error|ver-error`），并写入 `/state.deckError{local:{set,reason,type,code}, server:{set,type,code,text}}`。
- **证据**：源码关键字 `DECK ERROR server type=%u code=%u`、`DECK ERROR local reason=%s`、`NETMSG suppressed tag=%s`、字段 `deckError`（均已 grep 验证）；13:05 局 `/state.deckError` 两端 `set=false`，无阻塞弹窗。

### 4.5 主菜单叠加 / HINT_MESSAGE / CONFIRM_CARDS 阻塞

- **现象 1**：重连回对局后主菜单窗口叠在决斗画面上；**现象 2**：`MSG_HINT` 的 `HINT_MESSAGE` 弹 `wMessage` 后阻塞网络线程（`actionSignal.Wait()`），`curMsg` 停在 3、`/actions` 空；**现象 3**：`MSG_CONFIRM_CARDS` 强制面板（`wCardSelect`+`btnSelectOK`）同样阻塞。
- **修复**：`/join` 成功后隐藏 `wMainMenu`/`wLanWindow`，Pump 兜底 `UI hide wMainMenu (duel started)`；`HINT_MESSAGE` 自动确认（`UI auto-confirm kind=hint-message`）；`CONFIRM_CARDS` 自动点 `btnSelectOK`（`UI auto-confirm kind=card-select-confirm`）。
- **证据**：源码关键字全部存在（见 §8 校验）；排位局日志无这两类阻塞导致的冻结。

### 4.6 prompt 与快照 desync → 冻结 prompt 快照

- **现象**：`awaiting=true` 但 `/actions` 只有 `auto`、`curMsg` 变成 3（`MSG_WAITING`），策略误判并刷动作。
- **根因**：prompt 发布后服务端继续发消息覆盖 `g_shared`，`/prompt`/`/actions` 读到"最新消息"而不是"未答的 prompt"。
- **修复**：prompt 发布时冻结 `g_promptSnap`；`awaiting` 期间 `/prompt`、`/actions`、`/wait_prompt` 统一用冻结快照；非 prompt 时 `/actions` 返回空数组 + `reason:"not awaiting"`。
- **证据**：源码 `PROMPT publish seq=..`、`CHAIN publish ... (fromAnalyze=..)`；修复后 `STALL HARD` 消失（11:51→13:05 三局自然结算）。

### 4.7 `isWin/isLoss/isDraw` 判读（raw `winPlayer` 是座位号）

- **现象**：曾把 `MSG_WIN player=0` 误读成"我们赢"，实际本地视角是输。
- **根因**：`winPlayer` 是**服务器 raw seat**；`dInfo.lp` 是**本地视角**（`lp[0]`=我方）。guest 以 raw seat 1 进房时，raw 0 = 对手。
- **修复**：`/state` 新增 `winPlayerLocal = LocalPlayer(winPlayer)` 与 **`isWin`/`isLoss`/`isDraw`**；日志 `MSG_WIN player=<raw> localPlayer=.. reason=.. isWin=.. isDraw=..`；`/state.lp` 附 `lpOrder:"local"`。
- **证据**：13:05 局 `GAME OVER isWin=false reason=LP_ZERO ... raw=0 local=1`，`lp=[0,8000]`（我方 LP 0）一致；客户端日志 `MSG_WIN player=0 localPlayer=1 reason=1(LP_ZERO) isWin=0 isDraw=0`。

---

## 5. 实测记录表（客户端日志，2026-11-07）

| 时间（日志） | 结果 | turn | acted | trapsSet / trapsActivated | chainsTaken / chainsDeclined | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| 09:59:42 | 未终局（等对手/卡住） | 2 | 12 | 0/0 | 0/4 | 早期版本，`did NOT start` 之外的卡点 |
| 10:55:48 | 未终局（策略空转） | 1 | 43 | 0/0 | 0/1 | prompt/快照 desync 修复前 |
| 11:05:51 | 未终局（`stall-hard`） | 1 | 23 | 1/1 | 2/4 | 策略守卫在 auto 空转时退出 |
| 11:19:33 | 未终局（8min 上限） | 2 | 3 | 0/0 | 0/2 | 卡在 `curMsg=3`（HINT/CONFIRM 阻塞前） |
| 11:40:55 | 未终局（`stall-hard`） | 3 | 26 | 1/1 | 1/8 | prompt desync 修复前最后一局 |
| 11:53:47 | **自然结算（负，LP_ZERO）** | 3 | 94 | 1/0 | 0/84 | 修复 prompt 快照后第一局完整打完 |
| 12:05:44 | **自然结算（负，LP_ZERO）** | 2 | 45 | 0/0 | 0/42 | `isWin=false` 字段生效 |
| 12:41:55（12:42:18 局） | 10min 上限截断 | 3+ | 108 | 2/1 | 1/94 | 卡组选择修复后能正常开局 |
| 12:53:42 | **自然结算（负，LP_ZERO）** | 2 | 50 | 0/0 | 0/43 | 空 prompt 修复前最后一局 |
| **13:05:59** | **自然结算（负，LP_ZERO）** | **5** | **27** | 0/0 | **4 / 8** | **空 prompt 循环修复后**：手坑/陷阱候选恢复，`handTraps=1` 且 `rawCount=1` |

> 说明：`acted`/`trapsSet` 等取自策略日志 `stats`；`GAME OVER ... isWin=false` 表示**我方失败**（不是赢）。
> 完整逐局日志在 `ranked/logs/ranked-play-*.log`，13:05 局证据目录见 §8。

---

## 6. 掉线重连实验（线上排位，受控 drop）

| 项 | 观测 |
| --- | --- |
| 操作 | 对局中主动 kill 客户端进程（受控 drop），随后用同账号/同房间参数重启并 `/join` |
| 恢复耗时 | **约 13s** 回到对局（另有 `control-10260.log` 的 `RESUME journal loaded gapMs=6234`、`RESUME journal loaded gapMs=6855` 两次快速恢复记录） |
| 恢复内容 | 同一房间（`tiramisu.moenext.com:8911`，同密码）、对局继续；服务器会话回执与重连后的 prompt 正常 |
| journal | `mycard-bot/game/resume-context-7789.json` 保留 `pendingPrompt`/`chainStack`/`turn`，重启后 `/state.resume` 给出 `{stale:true,fromJournal:true,gapMs,...}` |
| 截图证据 | `ranked/logs/lan-rc-pre-20261107-100825-1.png`（掉线前）、`lan-rc-drop-20261107-100825-1.png`（掉线时）、`lan-rc-final-20261107-100825-1.png`（恢复后）；`ranked/logs/rc-room.json` 记录房间 |
| LAN 对照 | **LAN 服务端不支持中途续局**：掉线即时判负，重进能握手但收不到 STOC；详见 [`reconnect-lab.md`](reconnect-lab.md) §8（freeze 6.75s / drop 0.6s / supervisor lan 不重连） |

> 注意：排位重连的**边界条件**（重进窗口、被顶号、重连后服务端重发哪些消息、判负宽限期）尚未系统测试；
> 目前只验证了"受控 drop 后 13s 内可恢复并继续打"。

---

## 7. 已知限制 / 未完成

1. **胜率依赖策略**：客户端与管线已能完整打完；输局主因是 policy 过于保守（大量 `decline`/`to_bp`/`end`），不是卡死或字段缺失。
2. **`/wait_prompt` 不返回 `disconnected`**：设计文档 §6.1 的断线语义未实现；supervisor 目前依赖 `/net.alive`，不影响排位主流程。
3. **深链未实测**：真实对局只验证到 `chainDepth=1` 的多次连锁；`depth>=2` 的多重连锁仍按消息语义推演（见 `MCP-INTERFACE.md` §6.4 / `chain-semantics.md`）。
4. **排位重连边界未测**：重进窗口时长、被顶号处理、重连后服务端是否补发 prompt/摘要、判负宽限仍需专门测试。
5. **账号/风控**：仅用 `1173810` 一个账号；排位自动化有账号风险，不要多开排队。
6. **依赖客户端版本**：`/state.deckError`、`/state.isWin/isLoss/isDraw`、`/state.pipeline.recentMsgs`、`CHAIN raw` 等是本轮新增，旧 exe 没有。
7. **卡组合规**：`BlackwingHT2` 依赖排位服当前 lflist；换服/换表前先用 `lflist.conf` 复核。
8. **回放保存框（`STOC_REPLAY`）**：控制驱动下客户端**直接跳过**（日志 `replay: dialog skipped (control-driven, no wait)`），不阻塞网络线程；**排位 LP_ZERO 结算不触发该路径**（回放框只在特定结算出现）；已 **LAN 实机验证**（2026-11-13：双方各 2 次、`replay-save=0`、`stoc=23 stall=0`），排位侧暂无触发样本。

---

## 8. 证据索引（均已存在）

| 证据 | 路径 |
| --- | --- |
| 逐局日志（含 stats/胜负） | `ranked/logs/ranked-play-*.log` |
| 13:05 完整局 evidence（prompt/state/ui/net/客户端日志尾部） | `ranked/logs/ranked-play-20261107-130559/`（`diag-final-prompt.json`、`diag-final-state.json`、`diag-final-ui.json`、`net-final.json`、`diag-client-log-tail.txt`、`policy.log`、`room.json`） |
| 排位重连截图 / 房间 | `ranked/logs/lan-rc-pre-20261107-100825-1.png`、`lan-rc-drop-20261107-100825-1.png`、`lan-rc-final-20261107-100825-1.png`、`ranked/logs/rc-room.json` |
| 卡组与卡表 | `mycard-bot/game/deck/Blackwing.ydk`、`BlackwingHT.ydk`、`BlackwingHT2.ydk`、`mycard-bot/game/lflist.conf` |
| journal / resume | `mycard-bot/game/resume-context-7788.json`、`resume-context-7789.json`；日志 `RESUME journal loaded/ignored` |
| 重连设计与实测 | [`reconnect-lab.md`](reconnect-lab.md)、[`RECONNECT-DESIGN.md`](RECONNECT-DESIGN.md)、[`net-probe.md`](net-probe.md)、`ranked/logs/supervisor-t30.jsonl` |
| 客户端日志关键字（grep 验证存在） | `CHAIN raw selecting=..`、`CHAIN analyze curMsg=.. rawCount=.. autoHandled=.. hand=[..] handTraps=..`、`CHAIN publish seq=.. cands=.. (fromAnalyze=..)`、`PROMPT skip auto-handled`、`PROMPT publish seq=..`、`deck: select combo name=.. -> confirmed`、`ready: clicking HP_READY via UI`、`MSG_WIN player=.. localPlayer=.. isWin=..`、`NETMSG suppressed tag=..`、`UI auto-confirm kind=hint-message|card-select-confirm`、`UI hide wMainMenu (duel started)` |

---

## 9. 2026-11-13 补充：`/state.match` 与 `control_match`（LAN 已验证）

- **客户端 `/state.match`**（2026-11-13 14:51:46 版起）：
  `{game, over, games:[{game,win,winnerSeat,reason,reasonName}], gamesWonLocal, gamesWonOpp, lastWinnerLocal, lastReasonName}`
  —— `win` 是本地视角、`winnerSeat` 是 raw 座位号；`over=true` 为整场结束（Bo3 到 2 胜）。
- **MCP `control_match`**（`bridge/mcp-server.mjs`）：`GET /state` → `{match, summary}`；`summary` 是中文一句话（"比赛结束：你赢了这场 Bo3（2:0）。最后一局原因：对手掉线/失联（DISCONNECT）" / "第 2 局进行中；当前大比分 1:0（你领先）"）；原因翻译 `SURRENDER/LP_ZERO/DECK_OUT/TIMEOUT/DISCONNECT`；旧客户端（无 `state.match`）返回 `fallback:true` 并降级到当前局。
- **LAN 验收**：`match-state-20261113-145150`——`/state.match` 三阶段 PASS（G1 `games[0]` → G2 两条 `2:0` → `DUEL_END` `over=true`）、`/start` latch PASS、`YGO_TP` PASS、`side_ok` PASS；`VERDICT: over=True won=2 games=2`。
- **回放跳过（LAN 首次实机）**：双方各 2 次 `replay: dialog skipped (control-driven, no wait)`、`replay-save=0`、`stoc=23 stall=0`。
- 证据：`ranked/logs/match-state-20261113-145150/`、`ranked/logs/lan-match-state-validation.md`（另见 `MCP-INTERFACE.md` §5.6 / §9 第 10 条）。

---

## 10. 2026-11-15 真实 LLM 使用反馈修复（最终版 `20:11:00 / 6,323,712 B`）

真实 LLM 通过 MCP 打排位时反馈 4 个问题；`19:05:42` 版修前 3 项，`20:11:00` 最终版补上 sort 直连 + announce 修复：

1. **战斗选攻击目标（已修复）**
   - 现象：旧版多怪兽选攻击目标时 `curMsg` 在 **15↔10** 反复、攻击消耗不结算（内核拒绝目标选择）。
   - 修复：`selectMin==0 → [0]`（空选择直接选第 0 项）、select 走直连字节、stale seq/snapshot 防护。
   - 验收：LAN 实机 PASS —— `send15=2 retry15=0`、`hex=0100`、LP `8000→3900→1850`、`loops=0`。
2. **TP 13 秒硬上限（默认自动应答）**
   - 旧版：`STOC_SELECT_TP` 出现后超 13s 未答 → 服务端直接 `eof` 踢人（LLM 实测连丢两个房）。
   - 修复：默认 **2s 内自动答"后攻"（`res=2`）**（env `YGO_TP_AUTO` / `YGO_TP_AUTO_RES`，`YGO_TP_AUTO_RES=1` 可改先攻）；人工覆盖必须 2s 内。
   - 实机日志：`TP auto-answered res=2`。
3. **判死误杀（已修复）**
   - 旧版：`YGO_NET_DEAD_SILENCE_MS` 默认 10s，自己回合思考会被误判 `confirmed_dead` → 提示管线冻结 → 被踢。
   - 修复：默认阈值改为 **60s**，且**我方回合/倒计时在走时不判死**（日志 `NET ALIVE reason=our-turn-idle`）；实机 40s 思考无 `NET DEAD`。旧 exe 仍建议显式设 `YGO_NET_DEAD_SILENCE_MS=600000`。
4. **`MSG_SORT_CARD` 响应格式（已实机验证）**
   - 响应是**裸位序字节、无长度前缀**：两张卡保持原序 = `hex=0001`；带前缀会死循环。
   - `20:11:00` 版：**已实机验证** —— `realMsg=25 len=3 hex=000102`（裸字节、无前缀），prompt 正常前进、无 `RETRY`；并改为**直连字节**、不再走 UI fallback（日志 `UI skip sort -> direct bytes`）。
5. **announce 140–143（新增修复，最终版）**
   - 现象：旧版 `curMsg=143` 之前会 `awaiting=false` 卡住（announce prompt 未发布）。
   - 修复：`kPromptMsgs` 纳入 `MSG_ANNOUNCE_RACE(140)/ATTRIB(141)/CARD(142)/NUMBER(143)`；`/prompt.announceNumberValues` 暴露 NUMBER 可用数值；`/actions` 提供 `announce_number` / `announce_race` / `announce_attrib` / `announce_card`。
   - 编码：**number=数值本身、race/attrib=掩码、card=卡号**（不是下标）。
   - 状态：**已实机验证**（`ANNOUNCE number values=5` → `realMsg=143 i=1` → 下一 prompt `firstid=25(SORT_CARD)` 前进；无 RETRY/卡住）。全部 5 项修复已全绿。

> 文档联动：`PLAYBOOK-FULL.md` §3.7.1（sort 已实机 `hex=000102`）、§3.7.2（攻击目标已修复）、**§3.7.3（announce 140–143）**、§0.1/§6.1（TP 自动/判死默认 60s）、§8（`curMsg=143` 排错）。

---

## 11. 2026-11-16 EOF guard（prompt 空等 → 服务端 AFK eof）

- **现象（真实）**：prompt 已发布给 LLM，但调用方 ~88s 没有任何 `CTOS_RESPONSE` → MC 排位服务端按 AFK 直接 `eof` 踢人（证据 `control-23776.log`）。
- **修复（`2026-11-16 10:25:14 / 6,327,808 / B2421E30…`）**：
  - `YGO_PROMPT_AUTO_DEFAULT_MS`（默认 **60000**，`0`=关）：prompt 发布后超过该时间无任何 `CTOS_RESPONSE` → 自动发**保守默认动作**，日志 `PROMPT auto-default msg=.. seq=.. kind=.. after=..ms (idle guard, LLM silent)`；
  - `YGO_PROMPT_IDLE_WARN_MS`（默认 **45000**）：先打 `PROMPT idle warning seq=.. msg=.. idle=..ms` 便于上层感知；
  - `/prompt` 新增 **`awaitingSinceMs`**（等待已持续毫秒，仅 `awaiting=true` 时）。
  - 默认动作：EFFECTYN/YESNO→否、CHAIN→decline（forced→第一 chain）、OPTION→0、IDLECMD→`to_ep`、BATTLECMD→`end_battle`、CARD→最小 select、PLACE→第一 place、POSITION→攻击、SORT→原序、ANNOUNCE_*→第一候选。
- **验证（`ranked/logs/eof-guard-validation.md`）**：
  - **positive PASS**：guard 20000ms（warning 10000ms）按住 prompt 30s → 10s warning、20s auto-default，`eof=0`；
  - **fast PASS**：正常快速作答，auto-default 不触发；
  - **negative PASS\***：`YGO_PROMPT_AUTO_DEFAULT_MS=0` → 无 auto-default；**LAN srvpro 不踢 eof，而是 180s `TIMEOUT` 判负**（与 MC 排位 ~90s eof 不同，`control-23776.log` 以 MC 为准）。
- **对 LLM 的要求**：不要依赖 guard；正常 60s 内必须答（`/prompt.awaitingSinceMs` 可看等待时长）。guard 只是保命兜底。

---

## 12. 2026-11-16 probe-fails 误判修复（`11:31:00 / 6,328,320 / 8DBDCDFF…`）

- **现象**：对手（Snake-Eye）长展开期间，客户端与对手均非我方回合（`awaiting=0`）：
  - `NET probe timeout fails=1 sinceStoc=4485ms` → `fails=2 sinceStoc=7469ms` → `NET DEAD reason=probe-fails` → `NET disconnected reason=error`；
  - 总静默仅 **~7.5s** 就被判死断线（旧 exe）；这段静默里其实对手正常在打。
- **根因**：`/tip` 探活有独立的 **2 次失败**阈值，且不受 `YGO_NET_DEAD_SILENCE_MS` 控制 → 与被动静默判死是两套逻辑，probe 路径会抢先误杀。
- **修复（`11:31:00` 版）**：
  - `/tip` 超时**不再单独判死**：只置 `probe_failed` 并打 `NET probe failed fails=.. (defer to passive silence guard)`；
  - 判死统一由被动静默阈值 `YGO_NET_DEAD_SILENCE_MS`（默认 60000）+ **我方回合/倒计时/`awaiting`/busy 守卫**决定（日志 `NET probe deferred (reason=our-turn/awaiting/busy/silence sinceStoc=..)`）；
  - 新增 `YGO_NET_PROBE_FAIL_MAX`（默认 **5**，仅控制降级/日志）。
- **验证（bot-scout，`ranked/logs/probe-fails-validation.md`）——A 组 PASS**：
  - **probe 模式**（`YGO_NET_PROBE=1 YGO_NET_PROBE_FAIL_MAX=1`，静默 12s；`probe-fails-probe-20261116-114335`）：`NET probe timeout fails=1 sinceStoc=1516ms` → `NET probe failed fails=1 (defer to passive silence guard)`（×2）；`/net.alive=true`、`state=healthy`、`closeReason=none`；**`NET DEAD reason=probe-fails`=0、`NET disconnected`=0**；静默结束后恢复 `NET probe reply rtt=641ms`、对局继续。**VERDICT: PASS**
  - **对照（probe 关闭 + 静默 70s；`probe-fails-passive-20261116-114625`）**：`NET DEAD reason=idle-no-packet since=60016ms` —— **被动判死路径仍有效**；probe 关闭时不会出现 probe 误判。**VERDICT: PASS**
  - **EOF guard 回归**：positive PASS（`PROMPT idle warning ... idle=10000ms` → `PROMPT auto-default ... after=20000ms`，eof=0）、fast PASS（auto-default=0、34 次作答）；与 guard 互不干扰。
- **对 LLM 的要求**：`/net.state == "probe_failed"` 或 `fails` 增长**不等于断线**（`alive` 仍 true）；对手长展开 7–8s 静默属正常，不要因为 `probe.fails` 提前 `/leave`。

---

## 13. 2026-11-16 攻击对手怪兽（选攻击对象）确定性验证 PASS

- **背景**：用户反馈"从对手视角看到 `BATTLE_START` 后 `timeLeft` 冻结"，怀疑旧版 15↔10 选目标死循环仍在。做确定性 LAN 场景验证（不依赖 policy 随机）。
- **确定性场景**（工具 `bridge/verify-battle-target-monster.ps1` + `.mjs`，证据 `ranked/logs/battle-target-monster-validation.md`）：
  - host deck `battle-test`（40 张 4 星通常怪，ATK 1900–2000）、guest deck `battle-test-low`（40 张，ATK 1500）；
  - 回合编排：双方先各召唤一只怪当靶子 → host 第 2 回合 `summon → to_bp → attack` → 出现 `MSG_SELECT_CARD(15)` 时对 selectable 第一张（对面的怪）提交 **raw `hex=0100`**（count=1 + `seqNo=0`）。
- **结果（新 exe `11:31:00 / 6,328,320 / 8DBDCDFF…`）**：
  - **单怪对单怪 2 连击**（`battle-target-monster-20261116-113956`）：`prompt=15 kind=bytes len=2 hex=0100` ×2、**`retry15=0`**、`firstid=110(MSG_BATTLE)=2`、guest LP **8000→7550→7100（每次 -450）**、eof=0。
  - **2 怪连打对面 2 怪**（`battle-target-monster-20261116-114129`）：`hex=0100`、`retry15=0`、`msg110=2`、guest LP **8000→7500→7100**（-500/-400）、eof=0、`timeLeft` 正常走时未冻结。
  - 6 次攻击序列（`battle-target-monster-20261116-112737`）：7 次 `MSG_BATTLE(110)`、guest 每次 -500（攻击对象是场上怪，非直击）、`RETRY after msg=15 = 0`。
- **结论**：
  - 当前 build 上"攻击对手怪兽并选目标"**正常**（`hex=0100` 被核心接受、战斗结算、无 15↔10 死循环、无 eof、`timeLeft` 不冻结）；
  - 旧 15↔10 死循环在确定性 LAN 场景**未复现**（旧会话里的 13 个 10→15→10 窗口可能已被 select 直连/编码修复解决）；
  - 用户在新版上"从对手侧看到 `BATTLE_START`/`timeLeft` 冻结"**更可能是对方客户端卡住/掉线**，不能归因我们的选目标路径；排查时先看对方 `/net`/决策是否在走。

---

## 14. 2026-11-17 有对象攻击的选择修复（逐卡 `select_card`）

- **现象（用户报告）**：攻击目标窗里看到两只候选（如 3000 / 1500），提交后**我方两只怪进墓地、对方 LP 不变**——实际是动作永远选中候选 `[0]`（那只是 3000 的对手怪，反击把攻击者打死），并没有按用户意图选 1500。
- **根因**：旧版 `BuildSemActions` 对 `MSG_SELECT_CARD` 只生成**一条** `select` 动作，编码永远取 `selectableList[0]`；LLM 无论选哪条 id 都落到同一张卡 → "总是打第一只 / 有对象的攻击不结算"。
- **修复（`15:18:21 / 6,329,344 / 7C7FB684…`）**：
  - `/actions` 对 `MSG_SELECT_CARD/TRIBUTE/UNSELECT_CARD`（`selectMin<=1`）**每个候选一条 `kind:"select_card"`**（`index=i`，label `attack target: card #i code=.. atk=.. def=.. loc=.. seq=..`），另保留 `kind:"select_auto"` 兜底；
  - 编码：`select_card` → `[1][候选 seqNo]`；`select_auto` → `[n][seqNo...]`；单目标 `id=0` 仍等价旧行为（兼容）；
  - `/prompt.selectableCards[]` 新增 `position`；战斗目标窗新增 **`isAttackTarget:true`**；
  - 日志：`SELECT picked=i code=.. seqNo=..`、`SEND RESPONSE picked=.. (select_card)`。
- **验证（bot-scout `attack-target-choice-validation.md`）A–E PASS**：
  - **A** 显式选 1500 → `SELECT picked=1` → 对方 LP 8000→7900（-100），我方攻击怪存活；
  - **B** 显式选 1900 → `SELECT picked=0` → 我方 LP 8000→7700（-300）、我方怪死亡、对方 LP 不变（证明选择生效）；
  - **C** `select_auto` 等价旧行为（第一只）；
  - **D** 直击回归正常；
  - **E** 多怪 2v2 两次 picked 均按期望；全程无 `RETRY after msg=15`、无 eof。
- **对 LLM 的要求**：`/prompt.isAttackTarget==true` 时**必须**用 `select_card` 按 `atk/def`（或局面收益）显式选；**不要用 `select_auto` / 旧 `id=0`**，否则永远打第一只。

---

## 15. 2026-11-19 看门狗回归修复（`clockRunning` 过期 `g_timeLeft`）

- **现象**：长回合/对手长考时客户端一直打 `NET ALIVE reason=our-turn-idle timeLeft=240`（`timeLeft` 长期不刷新、始终 240），**永远 ALIVE、无 `NET DEAD`** → 真掉线也发现不了。根因：`clockRunning` 用了过期的 `g_timeLeft`（只在某些路径更新），导致"我方回合+倒计时在走"的豁免恒真。
- **修复（`2026-11-19 17:33:31 / 6,330,368 / EC2B9CD1…`）**：
  - 客户端新增 `g_timeLeftTick`（最后一次 timeLeft 更新的时间戳）；
  - `clockRunning = ourTurn && clockFresh(<3s)`——倒计时只有 **3s 内刚刷新**才算"在走"，否则不构成豁免；
  - `effSilence = max(YGO_NET_DEAD_SILENCE_MS, oppTurn ? 60000 : 0)`（对手回合至少 60s 静默才判）；
  - 客户端 `net.heartbeat` **空闲（`since>10s`）时每 15s** 一条；`/net` 新增 `ourTurn/oppTurn/timeLeft/clockFresh` 诊断字段。
  - 已知细节：heartbeat 只在空闲计时路径打印，**连续操作/有包时不打**——不是故障（静默看门狗诊断）；若需要"无条件定时心跳"需后续版本加，不在本版。
- **配置建议**：**不要再长期设 `YGO_NET_DEAD_SILENCE_MS=600000`**（真掉线 10 分钟才发现）；用默认 **60000** 即可，最多 120000。
- **验证（bot-scout `ranked/logs/net-watchdog-validation.md`）4/4 PASS**：
  1. **对手静默 → 判死 PASS**（`net-watchdog-silence-20261119-175110`）：`NET DEAD reason=idle-no-packet since=60016ms eff=60000ms oppTurn=1 ourTurn=0 clockFresh=0`，随后 `NET alive recovered (hits=2 stoc=STOC_TIME_LIMIT)`（真实包恢复 alive，预期）；同一时刻我方回合侧只有 `NET silence diag`、**无 `NET DEAD`**。
  2. **我方回合 idle 25s → 不判死 PASS**（`net-watchdog-ourturn-20261119-175911`）：被测侧无 `NET DEAD`、`clockFresh=true` 采样可见（`ourTurn` 豁免生效）。
  3. **正常对局 2min → 不误判 PASS**（`net-watchdog-normal-20261119-180524`）：`deadLines=0`、`disconnect=0`、`alive` 持续 true（43 次采样）。
  4. **真实断开 → `/net` 正确反映 PASS**（`net-watchdog-eof-20261119-180925`）：`{"connected":false,"closeReason":"error","alive":false,"state":"disconnected","lastNetMsg":{"id":1402,"text":"网络传输发生错误。"}}` + 日志 `NET disconnected reason=error`；对照 kill guest 时服务端先发 `STOC_DUEL_END`，存活侧保持 healthy（正常结束≠掉线）。
- **口径**：瞬时 `NET DEAD` 后立刻被真实包恢复是预期行为；`/net.alive` 的 200ms 采样可能抓不到该瞬时窗口（不是漏判）。
- **对 LLM 的要求**：即使看门狗已修，仍建议**每 15–30s 调 `control_net`**（`alive/state/closeReason/sinceLastStoc/probe` + 新诊断字段）；`idle-no-packet`=被动静默判死、`disconnected`=socket 断、`probe_failed` 不是断线。

---

## 16. 2026-11-20 stall 诊断（对方卡住 vs 长考）

- **背景**：真人对局里出现"看起来没动静"的场景，需要区分 **对手正常长考**、**对方客户端/服务端卡住**、**我们自己掉线** 三种情况；旧版只能靠 `sinceLastStoc` 猜。
- **新增（`2026-11-20 15:34:59 / 6,329,856 / 19B8E843…`，只加诊断、判死逻辑不变）**：
  - `STOC_TIME_LIMIT` 对手侧（`who≠我们座位`）更新 `g_oppTimeLeft/g_oppTimeLeftTick`；
  - `/net` 新增 **`stallMs`**（对局中无入站 STOC 的毫秒数）、**`oppTimeLeft`**（对手剩余时间）、**`oppClockFresh`**（对手倒计时 3s 内刚刷新）；
  - 日志 `NET STALL since=.. awaiting=.. ourTurn=.. oppClockFresh=.. oppTimeLeft=.. state=..`（`YGO_STALL_WARN_MS` 默认 **120000**，每 **30s** 一条，仅诊断）。
- **判定**：
  - `stallMs>120000 && oppClockFresh=false` → **对方客户端/服务端卡住**（对手倒计时没在走，不是长考）→ **离桌重排**；
  - `oppClockFresh=true` → 对手在正常思考/长展开，继续等；
  - `alive=false`/`state=disconnected` → 是我们自己的连接问题（见 §15）。
- **`NET DEAD` 不变**：仍按 `YGO_NET_DEAD_SILENCE_MS`（默认 60000）+ our-turn/clockFresh 守卫；stall 只是诊断，不参与判死。
- **stallMs 判读以 `oppClockFresh` 为准**：对手回合的 `TIME_LIMIT` 不一定每秒推给我们，`stallMs` 可能自然增长——只有 `oppClockFresh=false`（对手倒计时 3s 内没刷新）才说明**对方真卡住**；`oppClockFresh=true` 是长考/长展开，继续等。
- **真实排位现场（PASS）**：2026-11-20 16:0x 一局（bot-scout 只读监控同一场）：
  - 开局 `turn=2`、LP `[8000,4000]`；**16:05:19 最后一条 STOC**；
  - +60s：`NET DEAD reason=idle-no-packet`（注意 `/net.connected=true`、`closeReason=none`——**socket 没断，是静默判死**）；
  - +120s：`NET STALL since=.. awaiting=.. ourTurn=.. oppClockFresh=0 oppTimeLeft=196 state=..` 每 **30s** 重复；`stallMs` 单调增；
  - 最后处理的 msg 是 **73 / 3**（没有新入站）；
  - 结论：**对方/服务端停滞**（对手从未回到 `oppClockFresh=true`），不是我们掉线、也不是客户端 bug/版本回归；与用户报告的两局**完全同型** → 该现象可归因为对方/服务端侧。
  - 处理动作：`control_net` 判定后 **`control_leave` 立即离桌重排**（优先于 `surrender`，见 `MCP-INTERFACE.md` §5.8）。
- **验证**：
  1) 真实排位 stall 现场 —— **PASS**（见上，对方/服务端停滞，与用户两局同型）；
  2) `stallMs`/`oppClockFresh` 判读 —— **PASS**（说明文档语义闭环；`stallMs` 单增不等于卡住，以 `oppClockFresh` 为准）；
  3) `NET STALL` 日志每 30s —— **PASS**（`YGO_STALL_WARN_MS=120000`，现场可见）；
  4) **NET DEAD 60s 独立 LAN 回归 PASS**（`net-watchdog-silence-20261120-162036`，正式 build `19B8E843`，用 **7798/7799** 端口避开 runner）：`NET DEAD reason=idle-no-packet since=60016ms eff=60000ms oppTurn=1 clockFresh=0`，随后 `NET alive recovered` —— 判死逻辑未被 stall 诊断改动。
- 证据索引（四块）：`ranked/logs/net-stall-validation.md` + `ranked/logs/net-watchdog-silence-20261120-162036/`（独立 LAN 60s 回归）+ 真实排位现场日志（bot-scout 只读监控）+ `net-watchdog-validation.md`（前版 4/4 基线）。

---

## 17. 2026-11-23 MCP 实战反馈修复（`14:53:57 / 6,334,464 / 6B7DD189…`）

来源：用户 MCP 化实战 BUG 报告（`ygo_pro_bot_dsh/logs/2026-11-23/BUG-REPORT-mcp.md`），poc 修复并出 `14:53:57` 版：

1. **`wait_prompt` 陈旧快照（BUG-2，已修）**
   - 现象：链已推进（`chainDepth` 1→2→3），`wait_prompt` 却反复返回同一旧快照（`seq` 重复）；`awaiting=false` 时**不阻塞、立刻返回旧快照**。
   - 修复：`/wait_prompt` 改为**阻塞到"新的且真正 awaiting 的 prompt"**（`seq>since && awaiting`），超时才返回最新快照；旧版 `|| !awaiting` 的 bug 去掉。
   - 文档纪律（仍建议）：判进度用 `/state`/`/actions`（新鲜）、轮询用 `/prompt`（非阻塞）；`wait_prompt` 只当"等下一个决策点"。
2. **候选卡 `ctrl/isMine` 恒 0/false（已修）**
   - 现象：我方卡显示 `ctrl:0`、`isMine:false`，判断敌我一度只能靠卡名反查。
   - 修复：候选卡字段修正；新增 `selectableCards[].resp`。
3. **选卡响应字节 = `seqNo`/`resp`，不是列表下标（BUG-3，已修+字段化）**
   - 现象：`selectableCards[].i` 是列表下标，但响应字节要的是 `seqNo`（select_seq）；按 `i` 拼 hex 会选错卡（实战白送一张强欲而贪欲之壶）。
   - 修复：候选卡新增 **`resp`**（= `seqNo`）；**响应 `hex="01"+resp hex`**；文档强调首选 `control_actions` 的 `kind:"select_card"`，不要手拼。
4. **BUG-1 归类：外部断线（D-DISCONNECT）**
   - 现象：应答已发出（`SEND RESPONSE ... i=1`）后服务端无任何 STOC、probe 连续超时（`fails=1..5`）、最终 `NET disconnected reason=error`；`match.games` 为空 → 整场作废。
   - 归类：**服务端/网络侧外部断线，不是客户端逻辑 bug**（客户端按规范检测上报）；1 次不足以定性，第 2 次按 `PITFALLS-2026-11.md` 取证。
5. **Game1 `reason=3 TIMEOUT` 判负（节奏问题，已写入 skill）**：240s 回合时钟被"每步查卡/翻文档/反复全量读"耗尽；文档已加"打牌纪律 / 时间预算"（一回合约 30 次调用硬预算）。
- **验证（bot-scout `ranked/logs/wait-prompt-ctrlmine-validation.md`，正式 build `6B7DD189`）4 组 PASS**：
  1. **BUG-2 wait_prompt**：旧 build `7C7FB684` 对照——`awaiting=false` 时 **2ms 返回旧快照**（`staleImmediate=true`、seq 不变，缺陷复现）；新 build `since=3, awaiting=false` → **阻塞 12895ms**，返回 `seq=4, awaiting=true, curMsg=11`、`staleImmediate=false`，`chainDepth` 与 `/state` 一致；已有 prompt 时 **2ms 快速返回**（`fastPath=true`）。证据：`wait-prompt-ctrlmine-20261123-151154/`（before 对照 `-151700/`）。
  2. **BUG-3 `ctrl/isMine/resp`**：`myHand ctrl=0 isMine=true`、`myMonsters ctrl=0 isMine=true`、`oppMonsters ctrl=1 isMine=false`、`name` 可读；战斗目标窗 2 张对手卡 `ctrl=1 isMine=false resp=0/1 == seqNo`（`ctrlMatchesIsMine=true` 全部成立）；旧 build 无这些字段且对手卡 `ctrl` 恒 0。
  3. **`resp` → hex 提交**：`/act?seq=8&hex=0100`（`resp=0` 的铠蜥蜴）→ `SEND RESPONSE curMsg=15` → `firstid=110(MSG_BATTLE)`，guest LP `8000→7500`（-500 = 2000 ATK − 1500 DEF），host 攻击怪存活——证明选中的是 `resp` 对应的卡，不是列表下标。
  4. **回归**：`summon → place → to_ep → to_bp → attack` 全 `/act_id` 正常，`retry=0`、无 RETRY/eof/disconnect，`inDuel` 全程 true、turn 正常递增。
- **备注**：`mcp-server.mjs` 里 `control_wait_prompt` 的描述已同步为"≤15:34:59 旧行为 / 14:53:57+ 已修"（lead commit `16e7553`）；**运行中的 MCP server 需重启才会加载新描述**。

---

## 18. 2026-11-26 座位坐标修复（guest 阵营反向）

- **现象**：guest 侧（`mySeat=1`）看到**自己的卡 `isMine:false`**、chain label 显示「对手」；**对手的卡 `isMine:true`**。host（`mySeat=0`）恰好正常，因此长期被掩盖；此前文档只能建议"用卡名反查"判断敌我。
- **根因**：内核 `controler` 是**本地视角**（0=我、1=对手），而 `mySeat` 是**服务端座位**；旧代码直接 `isMine = (ctrl == mySeat)`，guest 时整条链反了。`chainCandidates` 还存在"isMine 先于 ctrl 计算"的顺序 bug，chain 路径 label「我方/对手」也跟着错。
- **修复（`2026-11-26 10:26:12 / 6,335,488 / 7D3A4D92…`）**：
  - 新增 `ToServerSeat(localCtrl, mySeat)`：`0→mySeat`、`1→1−mySeat`、`>=2` 原样；
  - 手牌/场面、候选卡、`chainList`/`chainStackSnap`/`chainStackFull`/`chainCandidates`、`places`（含 `ctrlRaw`）、`CaptureChainAnalyze` fallback **全部统一**：`ctrl`=服务端座位、`isMine==(ctrl==mySeat)`、`name` 回填；
  - 修 `chainCandidates` 的 isMine/ctrl 顺序；chain 路径 label「我方/对手」用转换后 isMine；`lastChainEvent` 不动（本来就是服务端座位）。
- **验证（bot-scout `ranked/logs/seat-isMine-validation.md`，`seat-ismine-20261126-104522/`）PASS**：
  - guest 侧 `summonableCards ctrl=1 isMine=true`（自己）；host 视角 guest 的卡 `isMine=false`；双侧 `ctrl==isMine` 一致；
  - `places`：`ctrl` 服务端、`ctrlRaw` 本地、响应仍用 `bit`；
  - chain 回归：`我方[黑洞]/对手[旋风]` label 正确；
  - `resp`→hex 回归正常（`hex="01"+resp`）、`retry=0`、无 RETRY/eof。
- **文档**：`MCP-INTERFACE.md` §4.0 新增「座位坐标约定」；`PLAYBOOK-FULL.md` §4.1/字段字典补 `ctrl/isMine/ctrlRaw/mySeat/myPlayer`。**判断敌我用 `isMine`（`ctrl==mySeat`），不要再靠卡名反查。**

---

## 19. 2026-11-27 时点四态 `normal` + 默认 `normal`

- **背景（人工观察）**：`/ui` 的三按钮状态实际存在**第 4 态：三按钮全不按**（客户端冷启动默认），但旧版 `/ui` 把它**误报为 `avail`**（`chainMode:1`）；旧文档只记录 `0/1/2` 三态、`YGO_CHAIN_MODE` 默认 `avail`。
- **四种时点的正式定义（用户口径）**：

| 值 | 名称 | 行为语义 |
|---|---|---|
| 0 | **all**（全部时点） | 任何时候都给窗口，**不管有没有可用动作** |
| 1 | **avail**（全部可用时点） | **只要有合法动作就询问** |
| 2 | **ignore**（无视所有时点） | 不弹可选窗口、自动放弃；**但不会无视部分诱发效果**（强制/必发类仍会处理） |
| 3 | **normal**（常用时点，**默认**） | **在 avail 的基础上再过滤掉一些非常用的询问**（只问 spec/select-trigger 类窗口） |

- **修复（`2026-11-27 11:04:58 / 6,334,976 / C1FBADF9…`）**：
  - `chainMode` 正式扩为 **4 态**：`0=all（全部时点）/ 1=avail（全部可用时点）/ 2=ignore（无视所有时点）/ 3=normal（常用时点，默认）`；`chainModeName` 对应；
  - **进入对局默认 `normal`**（不再默认 `avail`）；`desiredChainMode` 也支持 `3`；apply/self-heal 按 **4 态**比较（旧版 3 态比较会把 normal 误判成 avail 而"纠正"回去）；
  - `YGO_CHAIN_MODE=all|avail|ignore|normal`（默认 `normal`）；保留 `alwaysChain/chainWhenAvail/ignoreChain` 原始布尔（normal = 三个全 false，实现细节）。
- **实现对应（脚注，仅供排障）**：auto-decline 门在 `duelclient.cpp:1886`——`all` 永不放弃；`avail` 仅 `count==0`；`normal` 在 `count==0 || specount==0`；`ignore` 无条件（`forced` 除外）。
- **文档**：`MCP-INTERFACE.md` `/ui` 字段表 + 时点四态表 + env；`PLAYBOOK-FULL.md` §4 字段表、启动配置（`YGO_CHAIN_MODE` 默认 normal）、§6.1 时间表"时点四态"行；README 更新记录。
- **验证（bot-scout `ranked/logs/chain-mode-normal-validation.md`，最终 build `C1FBADF9`）4 组 PASS**：
  1. **进局默认 normal（双侧）**（`chain-mode-20261127-110632/`）：`/ui` = `chainMode=3/name=normal`、三 bool 全 false、`desired=applied=3`、`applyPending=false`；host + guest 均是。
  2. **四态切换（guest 空闲侧重点 + host 对照）**：`all→0/alwaysChain=true`、`avail→1/chainWhenAvail=true`、`ignore→2/ignoreChain=true`、`normal→3/三 bool 全 false`；`desired/applied` 全程跟随、`applyPending=false`；guest 切换后 **150ms 首采样即正确（<1s）**；`/state.chainMode` 与 `/ui.chainMode` **28 采样 0 mismatch**；host 四态同样 PASS。
  3. **normal 下链功能正常**：guest 收到 `MSG_SELECT_CHAIN`（`chainCandidates=[{code:27243130,name:"禁忌的圣枪",ctrl:1,isMine:true}]`）→ `activate` ok、`advanced:true`；全程 `retry=0`、无 RETRY/eof。
  4. **中间 build `C9120889` 的 guest `/ui` real 不刷新已修**（对照 `chain-mode-20261127-110232/`）：root cause 是 `/ui?chain=` 未置 `g_snapshotWanted`、空闲 guest 无 STOC 触发 snapshot 重建；`C1FBADF9` 在 `ApplyChainMode` 末尾立即刷新 `g_shared` real 字段并置 `g_snapshotWanted`，guest 150ms 内生效。

---

## 20. 2026-11-27 SelfSeat 根因修复（`lastChainEvent` 阵营反）

- **现象**：guest 侧（`mySeat` 应为 1）看到 `lastChainEvent` 阵营文本反向（自己发动的卡显示「对手发动」）、`ctrl` 输出 0、`isMine` 全错；host（seat 0）恰好正常。
- **根因**：`SelfSeat()` 的旧逻辑依赖 `STOC_TYPE_CHANGE`/launcher `-c/-j` 推断；**MC 排位不保证发 `STOC_TYPE_CHANGE`**，且 launcher 用 `-d/-k` 会让 `-c/-j` fallback 失效 → guest 的 `mySeat` 被错判成 **0**。`lastChainEvent` 的阵营判断（服务端 `cc` 与 `mySeat` 比较）和全路径 `ToServerSeat` 都跟着错。
- **修复（`2026-11-27 15:03:45 / 6,335,488 / 33CF5166…`）**：`SelfSeat()` 在对局/换备期间（`isInDuel || isStarted`）**以 `dInfo.isFirst` 为准**——`isFirst==true ⟺ 服务端座位 0`（`mySeat = isFirst ? 0 : 1`）；`MSG_START` 后打日志 `SEAT resolved seat=%d isFirst=%d selftype=%d launch=%d` 供核对（guest 应 `seat=1 isFirst=0`；`selftype` 依赖服务器是否发 TYPE_CHANGE、`launch` 是 `-c/-j` 推断值，两者都不是 seat 依据）。
- **验证（bot-scout `ranked/logs/lastchain-side-validation.md`，`lastchain-20261127-150441/`）PASS**：
  1. **文本**：guest 发动黑洞 → guest `lastChainEvent = 我方发动 [黑洞]（黑洞 的效果）→ 连锁`；host 同时 = `对手发动 [黑洞]…`（25ms 高频采样抓到瞬时文本）；
  2. **字段**：host seat=0 / guest seat=1；guest `summonableCards ctrl=1 isMine=true`；guest `/lobby.isHost=false`；
  3. **日志**：guest `SEAT resolved seat=1 isFirst=0 selftype=1 launch=-1`；host `seat=0 isFirst=1 selftype=0`；
  4. **回归**：`/ui` 默认 normal、act/act_id 正常、`retry=0`、无 eof。
- **MC 排位复验待用户确认**：LAN 已 PASS；MC 环境（无 TYPE_CHANGE）由用户侧复验 `lastChainEvent` 文本 + `SEAT resolved seat=` 行。
- **文档**：`MCP-INTERFACE.md` §4.0 补 `mySeat` 来源/`SEAT resolved` 日志；`PLAYBOOK-FULL.md` §4.1/连锁字段补"敌我按 `mySeat` 判定"。

---

## 21. 2026-11-27 `side_ok` label 写死 + `changed` 字段

- **现象**：`/actions` 在换备阶段只有一条 `side_ok`，`label` 永远写死 `"keep side deck (no changes) and continue"`（task-35/36 遗留字面量），**即使已经 `/side_swap` 换过牌也不变**——与同一 JSON 的 `counts` 矛盾；LLM 因此以为换牌没生效而**重复换牌**（把 40/15/15 换重）。
- **根因**：label 是写死的字符串常量，没有跟随 `side_move` 的状态；且"没换牌"无法用 `counts` 判断（换出 A 换入 B 张数不变）。
- **修复（`2026-11-27 17:09:18 / 6,336,000 / 408C8C5A…`）**：
  - `label` 改**三态**：`keep side deck (no changes) and continue`（没换过）/ `confirm side deck (changed) and continue`（换过）/ `counts mismatch: fix main/extra/side counts before confirming`（张数与 `pre` 不一致，不能 done）；
  - `/actions` 返回对象新增**顶格 `changed`**（`/side_swap` 成功 → `true`；每个新换备窗口复位 `false`），`counts`/`sideError` 与它同级（**不在 `actions[0]` 元素里**）；
  - **`counts` 相等不代表没换牌，用 `changed` 判断**；`sideError:"counts must match"` 时先修正张数再 `side_ok`。
- **文档**：`MCP-INTERFACE.md` §5.5 加 `sidePending` 时 `/actions` 返回示例 + label 三态/顶格 `changed` 语义 + 旧版 bug 说明；`PLAYBOOK-FULL.md` §3.9 加换备纪律（先看 `changed`/`counts`；`no changes` 但 `changed:true` = 旧版 → 升级；别重复 `side_move`）。
- **验证（bot-scout `ranked/logs/side-ok-label-validation.md`，`side-ok-20261127-171659/`）6 条 PASS**：
  1. 初始：`label="keep side deck (no changes) and continue"`、`changed:false`、`sideError:null`、`counts 40/15/15 == pre`；
  2. 合法互换（main↔side 各 1）：`label="confirm side deck (changed) and continue"`、`changed:true`、`counts` 仍 40/15/15==pre、`sideError:null`（**计数守恒但 `changed` 正确为 true**）；
  3. 单向 main→side 1 张：`label="counts mismatch: fix main/extra/side counts before confirming"`、`sideError:"counts must match"`、`counts 39/15/16`；
  4. 补回守恒：`changed:true`、无 error；
  5. 双侧 `side_ok` → game2 `inDuel:true`；
  6. game2 surrender 后的新窗口：`changed:false` 复位；全程 `retry=0`、无 eof。
  - 注：**`changed` 是 `/actions` 返回对象的顶格字段**（实测确认与 `actions[]` 同级，不在 action 元素里）。

---

## 22. 2026-11-27 defense position 非法值 + `ignore` 吞诱发

- **现象 A（BUG-1，P0）**：`MSG_SELECT_POSITION`（`curMsg=19`）时 `/actions` 只有两项（`attack position`=1 / `defense position`=2）；**选 defense → 服务器不推进**（`seq` 原地不动、同一 prompt 连发，实测 `seq 10→11→12`）——低攻怪无法摆守备。
- **现象 B（BUG-4，P1）**：`chainMode=ignore(2)` 时 `curMsg 16 (SELECT_CHAIN)` 窗口仍反复弹给 LLM（`ignore` 不能压调用数）；更严重的是会**吞掉我方诱发**：日志 `CHAIN client auto-decline count=1 ignore=1 avail=0` → `SEND RESPONSE curMsg=16 len=4 i=-1`（本家"抽到时→特召"/"西艾萝抽卡"被自动放弃，2026-11-26 G2 白丢一回合）。
- **根因**：
  - A：`control_sem.cpp:144` 把 position 动作写死 `0x02`（`AddSem(...,"defense position",0x02,...)`），而引擎要 POS 位值（`ocgcore/common.h:75-82`：`POS_FACEUP_ATTACK 0x1` / `POS_FACEDOWN_ATTACK 0x2` / `POS_FACEUP_DEFENSE 0x4` / `POS_FACEDOWN_DEFENSE 0x8`）。**`0x02` = 里侧攻击**；合法掩码常为 `0x1|0x4`（表攻/表守）→ `0x02` 不在掩码内 ⇒ 非法响应 ⇒ 服务器忽略并重发 prompt。
  - B：auto-decline 门只按 `count/specount` 判断，**未区分候选归属**（我方诱发 vs 响应对手），`ignore` 无差别放弃。
- **修复（`2026-11-27 17:22:16 / 6,338,048 / 99FC53A3…`）**：
  - `MSG_SELECT_POSITION` 时捕获合法掩码（`msg[6]`）→ `/prompt.selectablePositions` + `selectablePositionsHex`；`/actions.position` **按掩码动态生成**（表攻/里攻/表守/里守），编码校验掩码、非法值拒绝；掩码单 bit 时客户端**自动应答**（不出窗口）。
  - **当前构建（`17:22:16`）action JSON 只有 `id/kind/label`、没有 `index`**：`act_id` 内部按 label 编码 POS 值（日志 `SEND RESPONSE realMsg=19 i=1/2/4/8`）。poc 已把 `SemActionsJson()` 改为输出 `{"id","kind","index","label"}`，但**该字段自下个 build（>17:22:16）才生效**。
  - `ignore` 的 auto-decline 门**保留含我方候选的窗口**（`activatable_cards` 有 `controler==0` 候选时不放弃）；新增 `YGO_CHAIN_IGNORE_KEEP_OWN`（默认 **1**，`0`=旧行为）；日志 `ownCand=.. ignoreDecline=.. keepOwn=..`。
- **文档**：`MCP-INTERFACE.md` §4.4 加 `selectablePositions`/`selectablePositionsHex`、§5 position 行动态 4 种（按 label 选、`index` 下个 build 起提供）、§8.1 `YGO_CHAIN_IGNORE_KEEP_OWN`、§4.7 `ignore` 保留我方诱发脚注；`PLAYBOOK-FULL.md` §3.7 position 行 + §4.4 字段。
- **验证（bot-scout `ranked/logs/position-mask-ignore-validation.md`，build `99FC53A3`）PASS**：
  1. **position（mask 0x5）**：`/prompt.selectablePositions=5`、`selectablePositionsHex="0x5"`；`/actions` 仅 `attack position (face-up ATK)` / `defense position (face-up DEF)`；选 defense → **`SEND RESPONSE realMsg=19 i=4`**（旧 `i=2` 已修）→ 推进、`repeatedSameSeq=0`、`RETRY after msg=19=0`；选 attack `i=1` 推进（证据 `position-ignore-pos3-20261127-174751/`、`-174909/`）。
  2. **mask 0x9**：actions = 表攻 + `defense position (face-down DEF / set)`，选它 **`i=8`** 推进（证据 `position-ignore-quick-20261127-175018/`）。
  3. **`ignore` 不吞我方诱发**：默认 `KEEP_OWN=1` 时「盈彩月夜之灯 库露雪」抽卡诱发 prompt 正常弹出（`chainCandidates isMine=true`、actions 有 chain/decline）；`YGO_CHAIN_IGNORE_KEEP_OWN=0` 无窗口（旧行为）（证据 `position-ignore-ignore-20261127-175737/`）。
  4. **回归**：四态 chainMode 全 PASS（进局默认 normal、切换 <1s）、`retry=0`、无 eof。

---

## 23. 2026-12-03 DUEL_END / 掉线后状态不复位（BUG-6/9）

- **现象**：
  - **BUG-6（对手掉线卡死局）**：对手 T1 掉线后 `/net = {connected:false, closeReason:"error", joined:false, inDuel:true, alive:false, state:"disconnected"}`，`/state = {inDuel:true, started:true, turn:1, winPlayer:-1}`；`POST /leave`（`control_leave`）返回 `{"ok":true}` 但**状态完全不变**（发两次也没用）→ **只能重启客户端**。
  - **BUG-9（DUEL_END 后不复位）**：Bo3 赢下 2:0 后 `lastStoc=STOC_DUEL_END`、`/state.match.over=true`，但 `/state.inDuel=true / started=true` 一直挂着 → 只能重启。`/match` 读比分正常。
- **根因**：control 模式下 `STOC_DUEL_END` / 掉线路径卡在 `actionSignal.Wait()` / `closeDoneSignal.Wait()`（等待者在阻塞点收不到唤醒），导致其后的 `dInfo` 复位（`isStarted/isInDuel/turn` 清零）**执行不到**；`inDuel/started` 来自 `dInfo`，`joined/connected` 来自 socket，两者永久矛盾。旧版还会误导守卫（`empty-room-guard` 靠 `started && inDuel` 判开局）。
- **修复（`2026-12-03 14:17:03 / 6,340,096 / C7E0BFD4…976B`，分支 `fix/duel-end-reset`）**：
  - `Control::SuppressModals()` + `NotifyDuelEnded(reason)`：`STOC_DUEL_END`/掉线/analyze-error/`/leave` 在控制模式下**跳过无人点击的模态等待**，先复位 `g_awaiting/g_promptSnap/g_seq/g_duelEnded`（日志 `DUEL_END reset reason=..`）；
  - 快照在 `g_duelEnded` 时强制 `started=false / inDuel=false / awaiting=false / curMsg=0` 并清链；
  - `/state.deadGame` + `/net.deadGame`：`g_duelEnded || (started && !joined)`（驱动侧一眼判死局，不用自己拼条件）；
  - `/leave` 进 handler **立即** `NotifyDuelEnded("leave")` 再排 Leave action（socket 已断也能清）；
  - 相关观测：`/net.gameMsgAgeMs` + `GAME MSG STALL`（>10s 每 5s）+ `DUEL_START waiting for MSG_START`（BUG-7"第二局开始后收不到包"）；`/prompt.mySeat`（BUG-8：`ctrl`=服务端座位、`isMine==(ctrl==mySeat)`，`recentEvents[].ctrl` 同口径）；`YGO_SUPPRESS_MODALS=0` 保持旧弹窗行为。
- **影响**：修复后 match over / 对手掉线**不需要重启客户端**（`/leave` 重排即可），排位连续跑不再白丢一段；驱动侧死局守卫可用 `deadGame` 单字段判定。
- **文档**：`MCP-INTERFACE.md` §5.7（`deadGame`/`gameMsgAgeMs`/死局判定）、§5.6（`match.over` ≠ 已复位）、§5.8（`/leave` 一进 handler 复位）、§4.1（`/state.deadGame`）、§4.2（`/prompt.mySeat`）；`PLAYBOOK-FULL.md` §3.11 生命周期 + §8 两行排错；`STRATEGIES.md` §4.5（`recentEvents[].ctrl` 服务端座位）。
- **验证（bot-scout `ranked/logs/duel-end-reset-validation.md`，正式 exe `2026-12-03 14:17:03 / 6,340,096 / C7E0BFD4…976B`；host 7792 / guest 7793 / LAN 7912）4 组 PASS**：
  1. **match（Bo3 2:1，`duel-end-match-20261203-144853/`）**：`/state = {inDuel:false, started:false, deadGame:true, match.over:true, gamesWonLocal:2, lastReasonName:"SURRENDER"}`；`/net.deadGame=true`；**不重启客户端**直接 `/host`+guest `/join`+`/ready`+`/start` 成功开新局；日志 `DUEL_END reset reason=STOC_DUEL_END`（双方）。
  2. **disconnect（杀 guest，`duel-end-disconnect-20261203-144956/`）**：host `/state` 立即 `inDuel=false, started=false, deadGame=true`（`match.lastReasonName="DISCONNECT"`、`winPlayer=1`）、`/net.deadGame=true`；`POST /leave` 返回后状态立即清；随后 `/host?match=0` → `ok:true`；日志 `DUEL_END reset reason=STOC_DUEL_END` + `reason=leave`。
  3. **BUG-7 观测（`duel-end-bug7-20261203-145042/`）**：`/net.gameMsgAgeMs` 18s 空闲递增 `406→…→14110ms`，收到 STOC 后归零重计；**抓到 3 条 `GAME MSG STALL`**（`ageMs=10016/15016 stoc=STOC_TIME_LIMIT awaiting=0`）；`DUEL_START waiting for MSG_START` 出现。
  4. **BUG-8 `ctrl`/`isMine` 自证（`duel-end-bug8-20261203-145149/`）**：`/prompt.mySeat` guest=1、host=0（与 `/state.mySeat` 一致）；`isMine == (ctrl == mySeat)` 成立（host 自己召唤 `ctrl0/isMine true`；guest `mySeat=1` 看对手 `ctrl0/isMine false`）；**报告"ctrl 错"是误读**。全程 `retry=0`、无 eof。

## 24. 2026-12-03 策略返回值无弃权语义（设计缺陷）

- **现象**：策略库只有布尔 + "OR 语义"（任一 `true` 就弹），**没有"不表态"的返回态**。于是策略在"不归我管"的窗口必须 `return true` 才能避免误过滤——而 `true` 在 OR 下会**否决**别的策略的 `false`，导致：**多条小策略无法共存**，想把 `handtrap-reactive` + `dedupe-same-code` 一起用就只能写成一个巨型策略；组合结果不可预测（谁 return true 谁说了算）。
- **根因**：`evaluate()` 契约只有 `true/false`（`null` 被当作非法值 fail-safe 弹），组合规则是二值 OR，缺少"弃权（abstain）"这一档；内置策略也用 `return true` 表达"不是我的窗口"。
- **修复（分支 `feat/strategy-filter`，commit `7c56fec`）**：
  - `evaluate(ctx)` 改**三态**：`true`=ask（弹）/ `false`=filter（不弹，bridge 自动 decline）/ **`null`/`undefined`/`{ask:null}`=abstain（弃权，不投票）**；`{ask:true|false, reason}` 同义；
  - 可选 **`meta.match(ctx) -> boolean`**：返回 `false` 直接弃权（不调用 `evaluate`），用于廉价窗口预筛；`meta.match` 异常/超时同样 fail-safe 弹；
  - **组合规则**：① 任一 `true` → 弹；② 否则任一 `false` → 不弹；③ 否则全弃权（或无人认领）→ 弹（`defaultAskWhenUncovered`）；④ 异常/超时/**非法返回值** → 弹（fail-safe，results 记 `error`/`timeout`）；
  - 内置 `handtrap-reactive`/`dedupe-same-code` 改为不属于自己窗口时 `return null`；
  - 日志/统计：`decision.results[].result` 枚举加 **`abstain`**，`control_filter_stats.byStrategy` 加 `abstain` 计数；`_template.js` 改三态说明；
  - 新增 `strategies/self-test.mjs`（`selftest/` + `selftest-error/`），5 项全 PASS：`true+abstain→ask`、`false+abstain→filter`（弃权不否决）、全弃权→ask、`meta.match=false`→abstain、非法值→`error`+fail-safe。
- **影响**：多个小策略可各管一块、可组合；"不归我管"不再需要越权 `true`，误否决风险消除；非法返回值仍由 fail-safe 兜住（不会静默漏窗口）。
- **文档**：`docs/STRATEGIES.md` §3（三态表 + `meta.match` + 组合规则 + "不归我管请返回 null"）、§7 内置策略、§8 安全守则、§10 引擎自测；`MCP-INTERFACE.md` §5.12（三态/结果枚举/`abstain` 统计）；`README.md` 更新记录。
- **验证**：`node strategies/self-test.mjs` → **5 passed, 0 failed**（离线、不连客户端）；`node strategies/test.mjs --dir fixtures/prompts` 4 个 fixture 正常判定。
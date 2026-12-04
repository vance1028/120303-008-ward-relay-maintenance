# 病区无线中继换电期间的遥测覆盖证明

## 现场资料

这里的设备及业务记录均为合成数据，供本机联调。每个数据流内的来件顺序以文件为准，设备原始读数和不同终端的时序字段各自保留。

`terminals` 给出设备可收发的轮次内时隙。一个轮次有六个时隙，值班中心可持续收发。`links` 由现场往返探测产生，`forward` 和 `reverse` 分别记录可以成立的方向及各自可用时隙，`boot` 为对测中继的启动段，不同启动段内相同序号不相认。逐跳转发必须在收到后，不同中继不得借用彼此的睡眠窗口。`relays` 给该轮次可用于传输的电量单位数和工单前已承诺的用量，同一个中继处理一次收发每方向消耗一单位。`maintenance` 为计划和手持机工作来件，`roundChecks` 记录人工巡检或新代次往返现场验证。
`rounds` 为计划可在其中安排的轮次，起止均含。共用一个中继时，同一时隙只能收发一帧。`wall-C` 的原中继 R4 另有一张换电请求。

`allocationWire` 记录中心和现场的配额来件，`staged` 只证明排程已发，`active` 证明该 `boot` 与 `round` 开始执行。 `coverageNeed` 列出测点最小需要的观测轮，`visitors` 给现场岗可承接的区域与轮次。 `legacy` 配额仅支持整轮。每个终端的已观察事实需要逐点核对。

## 运行

使用 Node.js 24 与 npm，无需安装第三方服务或 npm 包。用以下命令查看设备来件并检查资料和联调发送端。

    npm test
    node tools/device-feed.mjs show inputs.json roundChecks

发送端接收 JSON 文件中的对象数组。每次请求向提供的本机地址发送一个 `{stream, record}` JSON。使用 `send` 动作，并在流名后传入本机接收地址，即可将来件依文件顺序逐条送达。接收端的非 2xx 响应会停止发送。

## 本地终端通讯

设备替身监听本机回环地址。可在不同终端分别运行，端口 0 时输出系统分配的端口。

    node tools/fixture-peer.mjs inputs.json

通讯使用 TCP，一行一个 UTF-8 JSON 对象。来件流可按记录偏移读取，相同偏移重复读取得到相同记录。发给替身的请求包含 `op`、`stream`、`offset`、`limit`。读取用 `op=poll`，`offset` 从 0 开始，`limit` 是本次最大记录数。设备逐行返回 `kind=input`、`stream`、`offset` 与原 `record`。一页最后以 `kind=end` 返回 `next` 与 `complete`。偏移只是传输位置，各现场设备的消息身份以资料字段为准。

发出控制或办理送达命令时使用 `op=command`，附请求 `id` 与业务 `data`。终端把收到的原命令写到标准输出，并回复同一 `id` 的 `kind=transport-ack`。该收讫回执仅表示终端收到字节。业务状态、动作结果或实物证明仍以对应现场来件为准。

可把不同时间到达的记录放在一个文件的不同数据流中，也可为各设备进程提供不同资料文件。替身只交换所给来件，不推导设备动作或业务结果。基线测试会启动本机 TCP 及 HTTP。

---

# 维护接入服务（本仓库新增）

`server.mjs` 是沿用上述中心与设备消息协议实现的**维护接入服务（值班室中心侧）**：内存事件库装载 `inputs.json` 作为本地联调基线，同时接受 `{stream, record}` 来件、经 TCP 既有 `poll/command` 协议连接探头/中继/手持机替身，并提供维护办理与查询 HTTP API。无第三方依赖，Node.js 24。

## 运行

```bash
npm test                 # 11 个测试（含原有 4 个协议基线 + 7 个服务/协议联调）
npm start                # node server.mjs，默认 127.0.0.1:8787（可用 PORT 或 --port 改）
npm run plan             # 打印本资料的逐点核对与推荐计划（中文报告）
npm run plan:json        # 完整 JSON 分析/计划/台账
node server.mjs --port 8791 --input inputs.json --clock 14
```

启动后 `GET /` 是值班室看板（逐测点轮次台账 + 推荐安排 + 待确认配置），`GET /api/catalog` 是接口目录。

## 协议对接（不另造协议）

- **来件入站**：`POST /packets`（兼容 `/ingest`、`/api/ingest`），请求体就是 `tools/device-feed.mjs send` 发出的 `{stream, record}`；可直接：
  `node tools/device-feed.mjs send inputs.json allocationWire http://127.0.0.1:8787/packets`
  同身份/同内容重复送达幂等去重；基线已种子化，重放同一文件不会重复计账。
- **设备 TCP 总线**：服务内 `src/device-bus.mjs` 作为客户端连接 `tools/fixture-peer.mjs` 替身（一行一 JSON，`op=poll` 分页读流、`op=command` 下发）。运行时注册：
  ```bash
  node tools/fixture-peer.mjs inputs.json          # 输出 {"port": 49xxx}
  curl -s -X POST localhost:8787/api/peers -H 'content-type: application/json' \
    -d '{"id":"handheld:H7","role":"handheld","worker":"H7","host":"127.0.0.1","port":49xxx}'
  curl -s -X POST localhost:8787/api/peers/<id>/sync -H 'content-type: application/json' -d '{"stream":"roundChecks"}'
  ```
  `command` 的 `transport-ack` 只标记“替身进程收到字节”，巡检任务只有在该回执后才进入手持机实际收到视图；业务结论仍以 `roundChecks`/`allocationWire` 来件为准。可分别为更换前后的中继（`r1-old` / `r1-new`、`r4-old` / `r4-new`）或不同手持机启动各自替身进程并注册。

## 主要 HTTP API

| 方法/路径 | 作用 |
| --- | --- |
| `POST /packets` | 接收 `{stream,record}` 来件（device-feed 协议） |
| `GET /api/analysis` | 路径时隙可行性、中继电量/款式、配额采纳、证据核对、工单时间线 |
| `GET /api/ledger?asOf=N` | 每个测点每个需要轮次的逐点台账（`status` + `observed` + `evidenceGap`） |
| `GET /api/terminals` / `/api/terminals/:id` | 每测点台账与**下一次可核实状态**（机会、观察者、就绪度、依赖） |
| `GET /api/plan` / `POST /api/plan/generate` | 推荐往返批次与到场安排、工单换电时序、待确认配置依赖 |
| `GET /api/opportunities?from=N` | 中心手上可兑现的下一轮机会（按轮次排序） |
| `POST /api/tickets` | 开立新换电安排 `{id?,relay,rounds:[lo,hi]}` |
| `POST /api/tickets/:id/power-off` | 办理下电 `{round}` |
| `POST /api/tickets/:id/battery-replaced` | 办理回装 `{round,boot?}`（默认 `<relay小写>-new`） |
| `POST /api/round-checks` | 收取现场确认：`{kind:'visit',terminal,round,worker?}` 或 `{kind:'radio',terminal,round,relay,boot,arrivedRound?}` |
| `POST /api/inspections/reopen` | 重开巡检 `{terminal,rounds,reason?}`；无可用人力时返回 `unassigned/feasible:false` 并保留缺口 |
| `POST /api/allocations` | 登记配额来件 `{id?,kind:'staged'|'active'|'withdraw',relay,round,mode,slots?,prior?}` |
| `GET /api/relays` / `/api/relays/:id/config` | 各中继电量、唤醒时隙、款式、**实际采用配置**（仅 `active`）、待确认排程 |
| `POST /api/assignments/:id/dispatch` | 经 TCP command 把巡检派给对应工人手持机，收到 transport-ack 后标记 delivered |
| `POST /api/assignments/:id/confirm` | 现场确认巡检完成（写入 visit 来件并闭合安排） |
| `GET /api/handheld/:worker` | 手持机视图：**只返回实际接到（delivered/confirmed）的巡检** |
| `POST /api/peers`、`POST /api/peers/:id/sync`、`GET /api/peers` | TCP 替身注册、poll 同步、连接状态 |
| `GET /api/report`、`GET /api/events`、`GET /api/catalog` | 完整报告 / 来件与命令日志 / 接口目录 |

## 引擎规则（与题目约束一一对应）

1. **往返批次时隙衔接**：一轮 6 时隙；上行沿 `terminal→desk` 各跳 `forward` 选**严格递增**时隙（逐跳转发必须在收到后），回传沿反向路径用 `reverse` 选严格递增链，且首尾时隙必须落在探头 `awake`。`wall-A→R2→R3→desk` 上行时隙为 `[0]→[2]→[1]`，第二跳晚于第三跳，判定不可行——每跳都曾通也接不上。
2. **电量预算**：一个测点一次往返在一台中继上耗 2 单位（上行/回传各 1）；新增接力只能用 `budget-committed` 余量。资料中 R1=1、R2=1、R4=0 均不能再接新增往返，**只有 R3 余量 3 可承接一个新增往返**；R2 的 `w-c`（staged 整轮）因此不可采纳为 A15 方案。
3. **时隙/资源互斥**：同一中继同一时隙只能一帧；同一巡检员每轮只到一个现场点（含种子巡检事实的唯一可承接者推断）；计划求解器做约束搜索并返回确定性推荐。
4. **配额生命周期**：`staged` 只证明排程已发，`active` 才证明该 `boot+round` 开始执行；撤回只作用于 `prior` 记录（`w-d` 撤的是未确认的 `w-a`，不影响已 active 的 `w-b`）。旧款（`r1-old`/`r4-old`，`generation=legacy`）只接受整轮分配；新款（R2/R3）接受 slot 局部调整且不得与已确认窗口时隙重叠。
5. **证据时间纪律**：radio 来件只证明其 `round`（测量轮），`arrivedRound` 另存；`r1-old` 在 r12 测量、r16 才到达（此时 `r1-new` 已开机）是旧段迟到确认，**不得关闭 r14 现场巡检、不得覆盖 r15/r16**。`r1-new` r17 往返验证通过后，wall-A 才可逐个结束临时巡检并释放 R3。
6. **缺口保留**：台账对每个需要轮次给出 `observed/evidenceGap`；计划只交付“机会 + 待确认配置”，任何轮次在缺少该轮事实时保留时段与仍可用巡检，不用今天的连通性补齐昨天。

## 本资料的推荐结论（`npm run plan` 可复现）

- **wall-A（north，需 r14–16）**：r14 已有 H7 现场巡检事实（与 R3 r14 `w-b` active 窗口并存，active 非证据）；r15 无人力（H9 仅 south、H7 不在 r15）且 R1 新段当轮未确认 → 推荐 **R3 slot 批次 r15，时隙 [0,1,2,4]**（需新建配额并等 active/时钟确认；R2 `w-c` 因仅 staged 且电量不足被否决）；r16 推荐 **H7 到场巡检**（派发到 H7 手持机）；r17 `r1-new` 往返已验证，wall-A 恢复、临时巡检可结束。
- **wall-C（south，需 r14–17；R4 另有 m14 换电）**：r14 保持 R4-old 常规批次；m14 建议 **r15 下电 → r17 回装 `r4-new` → r18 新段往返验证**；r15 由 **H9 到场**、r16 由 **R3 slot 批次 [0,1,2,4]**（与 A15 不同轮，资源不冲突）、r17 由 **H9 到场** 兜底观察；r18 验证通过后关闭 m14 并释放 R3。
- 两层竞争单共享 R3 与巡检人力：计划按轮次/测点确定性分配，已送达/已确认的巡检在重新计划与竞争单登记后保持不变（`test/service.test.mjs` 覆盖）。

## 代码结构

- `src/engine.mjs`：纯领域引擎（路径时隙链、电量/款式、配额解释、证据核对、逐点台账）。
- `src/planner.mjs`：约束计划生成（巡检员/批次分配、工单错峰时序、待确认配置与结论）。
- `src/service.mjs`：事件库、幂等来件、业务办理、计划持久化与派发状态。
- `src/device-bus.mjs`：TCP 设备协议客户端（poll/command）与多替身总线。
- `src/http.mjs` / `server.mjs`：HTTP API 与服务入口。
- `tools/plan.mjs`：中文核对报告 CLI；`test/service.test.mjs`：服务与协议联调测试。

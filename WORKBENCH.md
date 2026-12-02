# 分拣滑道工作台（chute workbench）

在 `field-sim.mjs` 两台独立现场模拟器之上，提供一套**可实际下发/回收路线、记录入料/封签/认领、重连对账、纠正归属、班次交接**的 Node.js 工具。零外部依赖，Node.js 22 内置 `fetch`/`node:test`/`node:http` 即可运行。

- 旧线设备 `inputs/station-a.json`（`original-gate`，object 线格式，航道 R：`r1`/`r2`，动作 `arm-original`、`seal`，封签格式 `s-R<n>`）。
- 备用兜底设备 `inputs/station-b.json`（`fallback-gate`，lines 线格式，航道 U：`u1` 待核兜底格，动作 `arm-fallback`、`receive`、`claim`）。
- 独立线 V（`v1`，块 D/订单 Z，实收凭条 `c-D`）由台账直接登记，不经过模拟器。
- `inputs/case.json` 是工作日计划与现场事实；`inputs/consumer.json` 是接收仓沿用的封签簿（含不可变旧样例 `s-legacy`）。

## 1. 核心业务不变量

1. **模糊读头信号归并**：`entryBurst` 两个感应区只产生一条“弹回”信号；迟到的重复 `entry` 不产生第二块木料。
2. **候选不等于实占**：`exitEither`/`exitDirection` 只作候选与佐证；只有 `inBin`（实占）+ 封签/认领才构成可兑现路径。
3. **同一块只交一次**：设备事件按 `(source, boot, seq)` 去重；业务凭据按 `proof`/封签号/认领号去重；同一块的终态结算只有一条权威记录。重连重放（含面板重启后新 boot 重发同一回证）不会产生第二条可兑现路径。
4. **两种接收路径都合法、只有一处实际接收**：失联期间可以保留旧线 R 的路由凭条，同时从可达的 U 设备激活 `fallback` 兜底条件；引擎允许两条凭条并存为证据，但终态只能被一个凭据兑现。
5. **签走即锁定**：R 箱一旦以有效封签 `s-R*` 入账交货（或该格已有封签/结算），回收旧路线会被拒绝（`ROUTE_LOCKED_SEALED`），不能把旧路线当成已撤回。
6. **纠正不改历史**：补来出口记录推翻初步归属时，操作员显式 `correct`，追加纠正与新结算；原观察、实收、封签、认领、路线全部保留，旧结算进入 `settlementHistory`，竞争冲突关闭。
7. **两个出口封签格式不同、各自闭环**：R 用 `s-R<n>` 普通封签，经接收仓封签簿校对后记 `inventoryKind:"shipped"`；U 待核箱用 `q-U-<n>` 现场封签，凭接收台实际认领回证（如 `u20`）结转 `inventoryKind:"quarantine-claimed"`，不得复用已发货号。
8. **班次可交接**：交班清单给出未确认路线（`commanded`）、各格可用性、可直接交货箱、到接收台待查验件与开放冲突；新班可继续确认跨班路线，并让另一出口继续封有证商品。
9. **空格能真正拨给下一箱**：格口状态由路线预留/当前分配/未清实收/在格箱单推导；认领或清格后释放，`box allocate` 把等待的下一箱真正拨入。

## 2. 快速开始

两个模拟器各用独立状态文件启动（端口省略时首行打印回环地址；下面用固定端口便于抄写）：

```sh
node field-sim.mjs inputs/station-a.json /tmp/wb/a-state.json 47301 &
node field-sim.mjs inputs/station-b.json /tmp/wb/b-state.json 47302 &
```

初始化工作台台账并登记两台设备（`--device` 可重复，`--bind-lane` 把设备绑到航道）：

```sh
node workbench/cli.mjs init --state /tmp/wb/ledger.json \
  --device old=http://127.0.0.1:47301 --bind-lane old=R \
  --device fallback=http://127.0.0.1:47302 --bind-lane fallback=U

node workbench/cli.mjs sync --state /tmp/wb/ledger.json   # 首次对账
node workbench/cli.mjs status --table --state /tmp/wb/ledger.json
```

所有命令默认输出 JSON；`status --table` 输出中文值班看板。也可以启动 HTTP 工作台与看板：

```sh
node workbench/cli.mjs serve --port 8787 --state /tmp/wb/ledger.json \
  --device old=http://127.0.0.1:47301 --bind-lane old=R \
  --device fallback=http://127.0.0.1:47302 --bind-lane fallback=U
# 浏览器打开 http://127.0.0.1:8787/ （自动刷新的值班看板 + 操作表单）
```

一键自启模拟器并跑完四条验收剧本（U 兜底认领 / R 旧线封签 / 纠正改归属 / 跨班交接），每条含数十项断言：

```sh
npm run drill          # 等价 node workbench/drill.mjs all
npm run drill:u        # 只跑 U 分支
npm test               # 全量 17 个测试（含既有模拟器回环与工作台单元/CLI/HTTP/四分支验收）
```

## 3. 对照 `inputs/` 的标准操作员剧本

面板报告由“演练者”通过模拟器的 `POST /panel/report` 注入（工作台本身只调用 `/device`、`/events`、`/commands`，不触碰面板）。下表是 U 兜底分支的完整闭环；`workbench/scenario.mjs` 把两侧都自动化了，可直接作为可执行规格阅读。

| 营业分钟 | 现场/计划事实 | 操作员在工作台的动作 | 演练面板动作（由演练者执行） |
| --- | --- | --- | --- |
| 2 | A 在 gate-1 弹回，两感应区亮过 | `sync` 读入 `entryBurst`，归并模糊信号 | `POST /panel/report {"key":"bounce"}`（设备 A） |
| 4 | `planSwitch A R→U` | `plan --piece A --from R --to U --minute 4` | — |
| 5 | 旧线保留单块路径凭条 | `route issue --piece A --lane R --bin r1`（确定性命令号 `wb_old_arm-original_A`） | `panel/report {"key":"shared","command":"<命令号>"}`（A，回 `routeInstalled R-A/r1`）后 `sync --device-id old` |
| 6 | R/U 网关失联 | 杀掉/不可达 A 后 `sync`：old 记 `link=down`，fallback 仍成功 | （模拟失联：停止 A 进程；稍后用同一状态文件重启并重新登记 URL） |
| 6 | U 拨作待认领兜底格 | `route issue --piece A --lane U --bin u1`（角色自动为 `fallback`，命令 `wb_fallback_arm-fallback_A`） | A 设备 B：`shared`（`reserveQuarantine U-A/u1`）后同步 |
| 7/8 | `requestBox X r1`、`requestBox Y u1` | `box request --order X --bin r1`、`box request --order Y --bin u1`：两格分别被 A 的路线预留，箱单进入 `requested` 等待 | — |
| 9 | D 入 v1，凭条 `c-D` | `inbin --piece D --bin v1 --proof c-D`（重复同一 proof 返回 `duplicate`，只入一次） | —（独立 V 线） |
| 10 | `exitEither A [R,U]` | 同步读入候选信号，不改占格 | B：`near` |
| 12 | A 实占 u1，`proof u12` | `receive --piece A`（下发 `receive` 命令）→ 面板 `u-put` 带该命令号 → `sync`：u1 实占、A 入 `carton-W-u1`、U 路线转 `placed` | B：`u-put` |
| — | 现场封待核箱并转运接收台 | `quarantine-seal --piece A`（生成 `q-U-1`，箱单 `quarantine-sealed`） | — |
| 20 | 接收台认领，`proof u20` | `claim issue --piece A` → 面板 `u-claim` 带命令号 → `sync`：登记认领、封签簿追加 `quarantine-claimed(q-U-1, claimProof=u20)`、A 以 U 唯一结算、u1 释放 | B：`u-claim` |
| — | 下一箱拨入空格 | `box allocate --order Y --bin u1`（Y 真正拨入 u1）；重连 A 并对账后 `route recall --piece A --lane R --bin r1`（R 未签走，允许回收）→ `box allocate --order X --bin r1` | A 重启（同状态文件）后可补 `late-direction` 等 |
| 14+ | 重连对账 | 重启 A（同状态文件、新端口）→ `cli init --device old=<新URL> ...` 或库内 `registerDevice` → `sync`：已接受命令与旧事件对上，重复事件零摄入 | — |
| 16/17/23 | 迟到 entry、`sealSynced local-ticket`、`exitDirection reverse` | `external --kind entry ...`、`external --kind sealSynced --ref local-ticket ...`；同步 `late-direction` | A：`late-direction` |
| 换班 | 交班 | `shift close` 得交接清单（本分支唯一空格 `r2`）；`shift open --id S2` | — |

**R 旧线分支**（`npm run drill:r`）：同样先有 R 凭条；另登记 `inbin A r1 proof physical-r1`（`control.oldBinProof`），执行 `seal issue --piece A`（命令对象是订单 **W**，命令号 `wb_old_seal_W`），面板对 A 报 `seal-r`（`sealed s-R19/r1`，须带该命令号）后同步：`s-R19` 经封签簿校对为 R/`carton-W-r1`/`shipped`，A 以 R 封签唯一结算，箱进可交货清单。随后对 A 做 `POST /panel/reboot` 并用同一命令号重放 `seal-r`：新 boot 产生新观察，但封签去重，结算仍只有一条。U 兜底凭条可同时存在而不产生竞争路径；此时再回收 R 会得到 `ROUTE_LOCKED_SEALED`。

**纠正分支**（`npm run drill:correct`）：先走完 U 认领（初步归属 U/u20），重连 A 后补来 `s-R19` 重放封签、`reverse` 方向、迟到 entry 与 `local-ticket` 同步；台账自动开出 `cf-A-s-R19` 竞争冲突且**不覆盖** U 结算。值班员核对证据后 `correct --piece A --lane U --bin u1 --credential u20 --reason "..."`：冲突关闭、R 路线标 `superseded`（记录保留）、U 路线 `authoritative`；`bin release --bin r1` 把旧线重放封签箱转异常清格。库测试还覆盖反向纠正（R 初步结算 → U 实领推翻 → 纠正到 U，以及 U → R），旧结算均进入 `settlementHistory`。

**班次分支**（`npm run drill:shift`）：S1 完成 A 的 U 流程，并为 B/r2 下发 `arm-original` 但不取得回证；`shift close` 的 `pendingRoutes` 带上该跨班路线。开 S2 后先同步，再由面板补 `route-b` 回证（自定义站点资料中为 B/r2 增加的报告 `route-b`/`seal-b`，封签 `s-R21`、seal 命令对象订单 X），同步确认路线、登记 `physical-r2` 入料、`seal issue --piece B` + 面板 `seal-b`：新班中 R 出口继续封有证商品并通过封签簿校对。

## 4. CLI 命令参考

全局选项：`--state <path>`（默认 `./.workbench/ledger.json`，也可用 `CHUTE_STATE`）、`--device <id=url>`（可重复）、`--bind-lane <id=lane>`（可重复）、`--case`、`--consumer`。

| 命令 | 作用 |
| --- | --- |
| `init` | 建台账、播种 `case.json` 拓扑与 `consumer.json` 封签簿、登记设备 |
| `sync [--device-id <id>]` | 对账一台或全部设备（boot 换代自动切换游标；设备不可达只记 link=down） |
| `devices` / `status [--table] [--json]` / `snapshot` / `history [--type t] [--limit n]` | 查询 |
| `plan --piece A --from R --to U [--minute 4]` | 登记换道准备（不激活接收条件） |
| `route issue --piece A [--lane R] [--bin r1] [--role primary\|fallback] [--device-id old]` | 实际下发接收条件；同 `(设备,动作,对象)` 复用确定性命令号 |
| `route recall --route <id>` 或 `--piece A [--lane R] [--bin r1] [--reason ...]` | 回收路线；已签走/已兑现时拒绝 |
| `routes [--piece A]` | 路线台账 |
| `box request --order X --bin r1 [--minute 7]` | 登记箱请求；格口被预留/占用时箱单为 `requested` 等待 |
| `box allocate (--carton <id> \| --order X --bin r1)` | 把等待箱真正拨到空闲格（幂等） |
| `box release --bin r1 [--reason ...]` / `bin release ...` | 清格（搬运记录保留） |
| `inbin --piece A --bin u1 --proof u12 [--minute 12]` | 直接登记接收格入料（设备 `inBin` 事件由 sync 自动登记） |
| `seal issue --piece A` | 向 R 设备下发 `seal`，对象取该块订单（A→W、B→X） |
| `seal record --piece A --bin r1 --code s-R19` | 直接登记封签（设备 `sealed` 事件由 sync 自动登记并校验格式） |
| `quarantine-seal --piece A [--code q-U-1]` | U 现场封待核箱（默认生成 `q-U-<n>`） |
| `receive --piece A` / `claim issue --piece A` | 向 U 设备下发 `receive`/`claim`，供面板报告匹配 |
| `claim record --piece A --proof u20 --from u1` | 直接登记接收台认领（设备 `claimed` 事件由 sync 自动登记） |
| `book [--code s-R19]` | 封签簿全量或单码校对 |
| `trace --credential <号>`（或 `--code`/`--proof`） | 凭封签/实收/认领号追溯木块及后续全部处理 |
| `conflicts` / `resolve-conflict --id cf-A-s-R19` | 竞争冲突列表与人工关闭 |
| `correct --piece A --lane U --bin u1 --credential u20 --reason "必填"` | 显式纠正归属（可带 `--terminal`、`--by`、`--evidence a;b`） |
| `external --kind sealSynced --ref local-ticket --piece A [--minute 17] [--payload '<json>']` | 登记补来/外部记录（迟到扰动） |
| `shift open --id S2` / `shift close` / `handoff` | 班次切换与交接清单 |
| `serve [--port 8787] [--host 127.0.0.1]` | HTTP API + 看板 |
| `drill [all\|u\|r\|correction\|shift]` | 自启模拟器跑验收剧本 |

退出码：成功 0；业务错误（`WorkbenchError`）向 stderr 打印 `{error:{code,message,details}}` 并置 1。

## 5. HTTP API

`serve` 后所有接口收发 JSON；`GET /` 返回看板页面。错误状态码：`400` 参数/格式、`404` 设备或资源不存在、`409` 冲突（路线已存在、格口未空、路线锁定、封签号复用等）、`422` 业务规则、`502` 设备不可达。

```
GET  /api/health
GET  /api/status                 # 值班看板（设备/格口/箱/块/路线/封签/认领/冲突/可交货/待查验）
GET  /api/state                  # 完整台账快照（含全部日志条目视图）
GET  /api/history?type=&limit=
GET  /api/book?code=s-R19
GET  /api/trace?credential=u20
POST /api/devices                # {id,url,lanes:["R"]} 运行时登记设备
POST /api/sync                   # {deviceId?}
POST /api/plan
POST /api/routes                 # {piece,lane,bin,role?,deviceId?}
POST /api/routes/recall
POST /api/boxes/request          # {order,bin,minute?}
POST /api/boxes/allocate         # {cartonId?} | {order,bin}
POST /api/bins/release           # {bin,reason?}
POST /api/inbin                  # {piece,bin,proof,minute?}
POST /api/seals/issue            # {piece}
POST /api/seals/record           # {piece,bin,code,minute?}
POST /api/quarantine-seals       # {piece,code?}
POST /api/receive                # {piece}
POST /api/claims/issue           # {piece}
POST /api/claims/record          # {piece,proof,from}
POST /api/correct                # {piece,lane,bin,terminal?,credential?,reason,by?}
POST /api/conflicts/resolve      # {conflictId,resolution?}
POST /api/external
POST /api/shift/open             # {id}
POST /api/shift/close
```

POST 成功统一返回 `{ok:true, result:<方法返回值>}`。

## 6. 程序库接口

```js
import { Workbench, runAcceptance, startSim, panelReport } from './workbench/index.mjs';

const wb = await Workbench.open({
  statePath: '/tmp/wb/ledger.json',           // 追加式 JSON 台账，原子写
  casePath: 'inputs/case.json',              // 默认内置
  consumerPath: 'inputs/consumer.json',
  devices: [
    { id: 'old', url: 'http://127.0.0.1:47301', lanes: ['R'] },
    { id: 'fallback', url: 'http://127.0.0.1:47302', lanes: ['U'] },
  ],
});
await wb.sync();
await wb.issueRoute({ piece: 'A', lane: 'R', bin: 'r1' });
console.log(wb.board());
```

模块：

- `workbench/device-client.mjs`：模拟器 HTTP 客户端（两种 wire 归一化、boot 409、超时与不可达错误）。
- `workbench/ledger.mjs`：只追加日志 `Ledger` + 纯 reducer/视图；重放即重建。
- `workbench/sealbook.mjs`：两种封签格式与接收仓封签簿（含复用禁令）。
- `workbench/workbench.mjs`：领域门面（对账、路线、箱格、入料、封签、认领、冲突、纠正、班次、看板、追溯）。
- `workbench/server.mjs` / `dashboard.html`：HTTP API 与看板。
- `workbench/cli.mjs`：命令行。
- `workbench/scenario.mjs`：可执行验收剧本（自启模拟器、驱动面板、108 项断言），`drill.mjs` 是其 CLI 入口。
- `workbench.test.mjs` / `workbench-scenario.test.mjs`：`npm test` 会自动运行的测试。

## 7. 测试与可复现验收

```sh
npm ci --offline --ignore-scripts --no-audit --no-fund   # 零依赖
node inspect-inputs.mjs                                  # 资料检查
npm test                                                 # 全量 17 个测试：既有资料/模拟器 4 个 + 工作台 13 个
npm run drill                                            # 108 项端到端断言（临时目录，结束打印目录）
```

`workbench-scenario.test.mjs` 在临时目录中跑完整 `runAcceptance`（U/R/correction/shift 四分支，含杀进程重启、boot 换代重放、自定义班次站点资料），任何断言失败都会让 `npm test` 失败。

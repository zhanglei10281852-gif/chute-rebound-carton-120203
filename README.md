# 分拣滑道的弹跳窗口与合箱凭条

仓库提供本地演练的合成资料与 Node.js 22 资料检查入口。

## 资料协议

旧线 R 有两格、备用线 U 有一格，各有单独的出口和封签簿。旧线离线时可验证预下发的单块路径；备用出口接受待核箱，接收人凭实收令认领其内容。后者不能当作已完成该箱普通交付。

在离线窗口开始前可布置接收条件。`planSwitch` 及其 `ack` 只发起准备，设备此时仍允许选择旧线原路线或 U 的待核接收。设备只允许激活一种针对同一块的接收条件。收到选择或停用请求的网关回信不能替代落位回证。`exitEither` 只提供候选，`inBin` 才是实占。所有分钟以换班为零点，`control` 是独立扰动。

## 启动资料检查

在项目目录依次运行以下命令。测试覆盖输入目录、可移植启动与格式错误。

```sh
npm ci --offline --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs
npm test
```

## 现场接口

参见 [现场模拟器接口](field-link.md)。两台设备各用独立的状态文件，各自的上报资料及沿用的下游单据字段位于 `inputs/`。`npm test` 包含模拟器回环测试。

## 分拣滑道工作台

在模拟器接口之上，`workbench/` 提供一套可实际改道与封箱的 Node.js 工具（零依赖，Node 22）：下发/回收路线、事件对账（boot 换代、重连采纳设备已执行动作、幂等重放）、登记接收格入料/离线封签/接收台认领、同一块单次交付去重、R 与 U 两种封签格式及原 `inputs/consumer.json` 封签簿校对、竞争冲突与显式纠正（保留全部真实搬运记录）、班次交接清单、格口可用性/可交货箱/待查验件看板，以及 CLI、HTTP API 和浏览器看板。完整操作与接口说明见 [WORKBENCH.md](WORKBENCH.md)。

```sh
npm test      # 全量 17 个测试：既有资料/模拟器 4 个 + 工作台 13 个（含四分支端到端剧本）
npm run drill # 自启两台模拟器跑 U兜底/R旧线/纠正/班次 四剧本，108 项断言
node workbench/cli.mjs --help
```

典型流程（先按 [field-link.md](field-link.md) 启动两台 `field-sim.mjs`）：

```sh
node workbench/cli.mjs init --state /tmp/wb/ledger.json \
  --device old=http://127.0.0.1:47101 --bind-lane old=R \
  --device fallback=http://127.0.0.1:47102 --bind-lane fallback=U
node workbench/cli.mjs sync --state /tmp/wb/ledger.json
node workbench/cli.mjs route issue --piece A --lane R --bin r1 --state /tmp/wb/ledger.json
node workbench/cli.mjs status --table --state /tmp/wb/ledger.json
node workbench/cli.mjs serve --port 8787 --state /tmp/wb/ledger.json \
  --device old=http://127.0.0.1:47101 --bind-lane old=R \
  --device fallback=http://127.0.0.1:47102 --bind-lane fallback=U
```

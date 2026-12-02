# 现场模拟器接口

用不同的状态文件启动两台设备。端口省略或传 `0` 时，进程在标准输出打印自己的回环地址。任一进程可以单独结束并用同一状态文件启动。`inputs/case.json` 是工作日的计划和既有现场事实。`inputs/station-a.json` 和 `inputs/station-b.json` 保存两台设备各自可以报告的数据。`inputs/consumer.json` 给出沿用的单据字段及旧样例。

```sh
node field-sim.mjs inputs/station-a.json /tmp/station-a.json
node field-sim.mjs inputs/station-b.json /tmp/station-b.json
```

## 工作台可用接口

| 请求 | 设备返回 |
| --- | --- |
| `GET /device` | `source`、`role`、`boot`、`tail`、`wire`、`commands`。`wire` 表示来件格式。`tail` 为该代最后一个日志序号。 |
| `GET /events?boot=1&after=0&limit=4` | 从 `after` 之后返回至多 `limit` 条。设备重启后旧代请求返回 `409` 和新 `boot`。`limit` 可为 1 至 16。 |
| `POST /commands` | JSON 字段 `id`、`verb`、`subject`。新请求返回 `202` 和 `phase: accepted`。同一设备的相同请求重试返回 `200` 和原状态。相同 `id` 搭配不同动作或对象返回 `409`。 |
| `GET /commands` | 该设备接受的动作及目前阶段。`phase: observed` 附有本设备的 `receipt` 键，物理量和归属字段在事件。 |

`object` 格式返回 `{device,boot,records}`。每条 `records` 有 `seq`、`key`、`minute`、`kind`、`payload`。`lines` 格式的每行是 `[seq,kind,key,minute,payload]`。它通过连接和 `/device` 标识来源及代次，响应可能为空。各设备的序号、回证键和请求号各自在本设备有意义。业务凭据的语义以报告中的原始字段为准。`minute` 是模拟营业时刻，报告送达可以晚于该时刻。

## 演练台的现场输入

由演练者操纵设备面板。`POST /panel/report` 接受 `{key}`。若资料里的回证指定了动作，需要给 `{key,command}`，且该设备已接受相同动作和对象。面板可重送同一个报告以模拟网络重发。`POST /panel/reboot` 使用空 JSON 对象，开启新 `boot` 并从序号 1 重新写事件。设备接受的动作及其观察状态保留。如面板未重送旧代事件，工作台只能根据自己此前留下的证据与仍可查询的设备状态继续。面板属于演练输入，业务受理和实际接收仍各有自己的操作方。

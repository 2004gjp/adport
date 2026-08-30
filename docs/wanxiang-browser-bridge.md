# 万相台 Browser Bridge 执行契约

本文件定义 PR3 的本机 Browser Bridge。AdPort Core 是唯一控制面；Chrome 扩展只是 Wanxiang Browser Agent。

## 进程与信任边界

```text
AdPort MCP / Core
  -> packages/wanxiang (Provider + Bridge Server)
  -> ws://127.0.0.1:17772
  -> Chrome MV3 Browser Agent
  -> one.alimama.com 当前标签页
```

Bridge 只绑定 `127.0.0.1`，禁用 WebSocket 压缩并限制单条消息为 256 KiB。服务端和扩展使用安装时生成的 32 字节共享密钥做 HMAC-SHA256；密钥不进入 Git，也不通过日志输出。

## 三层执行身份

| 身份 | 语义 | 重复处理 |
|---|---|---|
| `operation_id` | 一项已经 preview 并批准的固定修改 | 目标、预期当前值和目标值不得变化；终态不能重开 |
| `attempt_id` | operation 的一次执行尝试 | 返回已有状态，绝不再次触发页面写入 |
| `apply_request_id` | 调用方的一次网络请求 | 网络重发必须复用该 ID 并返回原 attempt |

只有明确的保存前 `not_applied` 才允许新 attempt。新请求必须使用新的 `apply_request_id`，并在 payload 中带 `retry_of_attempt_id`。`succeeded`、`conflict`、`unknown` 以及越过保存屏障后确认未生效的结果都会封存 operation。

## 消息

连接建立后，服务端发送一次性 `challenge_id + nonce + expires_at`。Agent 返回带 `agent_id`、能力和 `sent_at` 的签名 `hello`。认证成功后，所有 command、result、phase、phase_ack 和 heartbeat 都必须签名。

读取 command 包含：

- `request_id`
- `operation_id`
- `expires_at`
- `method`
- `payload`

写 command 还必须包含 `attempt_id` 和 `apply_request_id`。命令过期、签名错误、身份字段冲突或页面身份不一致时，不会分派写入。

## 保存屏障

浏览器写入阶段必须严格连续，不能跳级：

```text
identity_verified
-> pre_read_verified
-> save_intent
-> save_clicked
-> post_read_verified
```

`save_intent` 不是点击后的记录，而是写前持久屏障：

```text
核对页面身份和当前值
-> 打开唯一编辑器
-> Agent 请求保存许可
-> 控制面持久记录 save_intent、租约和 fencing_token
-> 返回绑定 operation/attempt 的单次许可
-> 才允许 radio/input/change/blur
-> 点击唯一保存控件
-> 独立回读
```

屏障早于输入，是因为真实页面可能在输入、change 或 blur 时自动提交。PR3 安装配置固定 `writeEnabled: false`；PR4 在启用真实写入前仍须用只读探测确认页面是否存在失焦保存或自动提交。

## 断线和结果

- 未取得持久许可时断线：`not_applied`。
- 取得许可后断线、超时或无法证明回读：`unknown`。
- 页面账号、计划、单元、关键词或预期当前值不一致：`conflict`，禁止覆盖。
- 只有收到 `post_read_verified` 后才能接受 `succeeded`。
- 重连只重新握手和对账，不保存、排队或重放上一条写命令。

插件只保留共享密钥、Agent 身份以及有界的 request/attempt/operation 安全回执。规则、建议、计划状态、批量编排和最终审计不得进入扩展 localStorage。

## 当前交付边界

PR3 接通签名 Bridge、精确只读定位、阶段屏障和模拟写执行协议；Wanxiang Provider 的公开写接口仍关闭。第一条真实关键词改价属于 PR4，必须展示当前值和目标值并获得新的人工确认，完成一次保存后回读与审计即停止扩展。

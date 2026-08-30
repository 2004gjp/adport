# PR1：可靠执行契约

本 fork 将 AdPort 原先以布尔值为主的写入结果，替换为持久、Provider 中立的可靠执行契约。
本 PR 不新增万相台选择器、不连接浏览器，也不执行任何真实广告写入。

## 三层身份与重放

- `operation_id`：一项不可变、已经批准的业务修改；
- `attempt_id`：该修改的一次执行尝试；
- `apply_request_id`：调用方的一次执行请求。网络重发必须复用该 ID，并返回原 attempt 的进度或结果。

显式重试必须使用新的 `apply_request_id` 并提供 `retry_of_attempt_id`。只有上一 attempt 已持久结算为
保存前 `not_applied`、未越过写入屏障，并且旧执行器已退出或被隔离，才允许创建下一 attempt。

批准哈希同时冻结原始 operation、策略 guard 和 Provider preview。相同的有效批准快照复用既有
operation；不能通过重复预览创建两个等价写入。任何输入、策略强制结果或读取快照变化，都必须重新批准。

## 目标执行权与重新读取

账本按 `targetKey` 原子领取执行权。同一目标同时只能存在一个 `executing` operation；Postgres 使用
事务级 advisory lock，SQLite 使用 `BEGIN IMMEDIATE`。保存许可签发前会再次核对 operation、attempt、
租约、fencing token 和目标执行权。

领取 attempt 后、调用 Provider 写入前，Policy Engine 会用批准时冻结的 guard 再次执行 preview：

- 与批准快照一致：继续执行；
- 当前值、身份或 preview 发生变化：结算为 `conflict`，不调用写入；
- 当前策略比批准时更严格：旧批准失效，要求重新预览；
- 当前策略放宽：仍使用原批准 guard，不能把已批准的 PAUSED 创建改成 ENABLED。

这条重新读取规则同样适用于显式重试。

## 结果传播

`WriteResult` 是以下判别联合：

- `succeeded`（`applied: true`）；
- `conflict`（`applied: false`）；
- `not_applied`（`applied: false`）；
- `unknown`（`applied: null`）。

每次结果必须带通用 `ExecutionEvidence`。证据最大 256 KiB，包含常见密钥字段时会在进入持久审计前
被拒绝。只有 `succeeded` 会把 finding 标成 `applied`；`unknown` 会进入 `manual_review`。

结果和三层身份已贯通 Policy Engine、guarded tools、SQLite/Postgres 账本、JSONL/Postgres 审计、
recommendation、MCP 与 CLI。

## 保存前持久屏障

Policy Engine 为每次 attempt 提供执行上下文。Provider 在最早可能改变平台状态的动作之前，必须等待
`beforeWrite(evidence)`。账本先持久写入 `write_intent`，再返回绑定当前 fencing token 的保存许可。
Provider 未取得该许可却报告 `succeeded` 时，结果会降级为 `unknown`。

所有现有 API Provider 已在平台变更请求前接入该屏障。万相台接入时，屏障必须放在最早可能触发平台
写入的动作之前，不能机械地只放在可见“保存”按钮之前。

## 权威账本与审计投影

本地运行时使用 `ADPORT_HOME/operations.sqlite`；SQLite 模块延迟加载，Cloud 构建不会求值本地原生模块。
AdPort Cloud 注入租户隔离的 Postgres 账本，迁移为
`20260830123000_reliable_execution_ledger.sql`。

两套账本均提供：

- operation 批准去重与目标执行权；
- apply request 原子防重；
- attempt、单调 fencing token 和可续租 lease；
- 保存许可与 append-only 账本事件；
- 原子结果结算；
- 屏障前租约恢复为 `not_applied`，屏障后恢复为 `unknown`；
- 目标粒度 UNKNOWN fence；
- 待导出终态及 `audit_exported` tombstone。

账本是执行事实源。审计导出失败不会重新调用 Provider；后续 projector 会从账本重试导出。租约恢复的
UNKNOWN 也会投影到审计和关联 finding。Cloud 审计按 `operation_id + attempt_id` 去重。

短生命周期 pending 记录到期删除时，只会把账本的 `pending_id` 置空，不会级联删除权威 operation、
attempt 或 UNKNOWN fence。

## 工具字段和目标粒度

guarded write 返回 `operation_id`、`attempt_id`、`apply_request_id`，并接受可选的
`apply_request_id`、`retry_of_attempt_id`。首次 apply 省略请求 ID 时，会从 pending ID 生成稳定的兼容 ID。

现有工具默认从 payload 中的实体 ID 构造“Provider + 账号 + 工具字段 + 实体”目标键；创建操作没有实体
ID 时保守地使用集合粒度。Provider 可提供更精确的 builder。万相台关键词工具将显式使用账号、计划、
单元、关键词和字段身份，确保一个关键词 UNKNOWN 不会停止无关目标。

recommendation 会持久保存 pending/operation/attempt/request 绑定。终态后只允许完全相同的请求重放，
因此响应丢失时可以查询原结果，但不能借 finding 状态绕过审批创建新写入。

## 已覆盖的故障用例

测试覆盖：重复批准快照、同目标并发 operation、并发 request/permit、参数漂移、guard 冻结、重试前
重新读取、显式重试门槛、过期 fencing token、租约在屏障前后过期、旧 permit 重用、保存屏障、
UNKNOWN 隔离、不同实体隔离范围、恢复审计/finding 投影、审计导出重试、证据密钥拒绝、批准精确过期、
recommendation 终态重放与 append-only 账本事件。

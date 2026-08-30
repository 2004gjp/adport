# 万相台关键词只读契约（PR2）

PR2 的目标是先把“能读什么、如何精确定位、能力缺失如何表达”接入 AdPort，
不连接真实 Browser Agent，也不增加任何页面写入入口。

## 核心接口变化

`keyword` 现在是 AdPort 的标准化实体层级。每个 Provider 必须通过
`ProviderCapabilities.reportLevels` 声明可以真实返回的报告层级。

规则包必须声明：

- `requirements.level`：需要读取的实体层级；
- `requirements.metrics`：运行规则需要的指标。

AuditRunner 按规则包契约发起查询。Provider 不支持该层级时，在读取前返回
`CAPABILITY_UNAVAILABLE`，不会把不支持伪装成空数据。

## `packages/wanxiang`

第一版公开五个只读能力：

- `listAccounts`
- `listPlans`
- `listKeywords`
- `readKeyword`
- `getKeywordReport`

精确关键词目标由四层不可省略的身份组成：

```text
account_id → plan_id → unit_id → keyword_id
```

标准化关键词报告会主动从账号枚举计划和关键词，再按完整目标读取报告；它不依赖
用户预先把 Chrome 停在某个关键词详情页。Browser Client 会校验响应中的目标身份，
页面返回的计划、单元或关键词与请求不一致时拒绝结果。

如果 Agent 不支持关键词报告，或者具体报告缺少规则请求的指标，Provider 返回
`CAPABILITY_UNAVAILABLE`。空计划、空关键词仍可表示“账号当前确实没有对象”，但不能
用空数组或零值替代未实现、页面不兼容或读取失败。

## 工具表面

PR2 提供以下只读工具：

- `wanxiang_accounts_list`
- `wanxiang_plans_list`
- `wanxiang_keywords_list`
- `wanxiang_keyword_read`
- `wanxiang_keyword_report`

它们可通过 `createWanxiangModule(client)` 注入 AdPort 的同一个 Provider Registry 和
Tool Registry。标准 CLI/MCP 运行时暂不自动装载该模块，因为 PR3 的签名握手和本地
WebSocket Bridge 尚未实现。

## 明确不在 PR2 中完成

- 不监听 localhost 端口；
- 不连接或修改现有 Chrome 插件；
- 不创建 preview/apply 写工具；
- 不点击输入框、保存按钮或触发失焦写入；
- 不宣称脱敏 fixture 等于真实万相台页面读取。

PR3 将在这一只读契约上增加带共享密钥、签名、重连对账和防重记录的 Browser
Bridge。PR4 才会在展示具体当前值和目标值并获得人工确认后，接通一个关键词的真实
修改闭环。

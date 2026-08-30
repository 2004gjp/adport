# AdPort 万相台 Browser Agent

这是 AdPort 的浏览器执行端，不是第二套控制面。它只负责：

- 在同一个万相台标签页中定位账号、计划、单元和关键词；
- 读取当前值；
- 在控制面持久签发保存许可后执行一个字段修改；
- 保存后独立回读；
- 把原始浏览器证据返回 AdPort。

规则计算、建议、preview、人工批准、重试资格、最终状态和审计都在 AdPort Core。插件不保存这些业务状态，也不批量编排修改。

## F 盘安装

在仓库根目录执行：

```powershell
pwsh -File .\scripts\install-wanxiang-browser-agent.ps1 `
  -ExtensionPath F:\Documents_Archive\taobao\adport-wanxiang\packages\wanxiang\browser-agent `
  -AdportHome F:\Documents_Archive\taobao\.adport
```

安装器会在 F 盘创建或复用 `wanxiang\bridge-secret`，并生成被 Git 忽略的 `generated-config.js`。密钥不会输出到控制台。初始配置固定为 `writeEnabled: false`。

随后在 `chrome://extensions` 打开开发者模式并“加载已解压的扩展程序”，选择本目录。Bridge 只允许连接 `ws://127.0.0.1:17772`。

启动带万相台 Provider 的 AdPort MCP：

```powershell
pwsh -File .\scripts\start-wanxiang-adport.ps1 `
  -RepositoryPath F:\Documents_Archive\taobao\adport-wanxiang `
  -AdportHome F:\Documents_Archive\taobao\.adport
```

MCP 只有在这条显式启动路径中才会开启 Bridge；普通 AdPort 启动不会自行监听端口。

## 安全边界

- 每条命令都带签名、到期时间和 request/operation 身份；写命令另带 attempt/apply_request 身份。
- 同一 attempt 只能触发一次。断线重连只恢复连接，不重放写命令。
- `save_intent` 的持久许可早于输入、change、blur 和点击保存。
- `unknown`、`conflict` 和成功 operation 都会封存，不能靠重连或新 attempt 绕过。
- PR3 默认只读。真实页面的失焦保存行为必须在 PR4 先做只读探测，真实改价仍需展示当前值和目标值并再次人工确认。

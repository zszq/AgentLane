# AgentLane 0.8.0-alpha.8

## 多网页模型接入（输入框上方独立审批卡片 + 进展汇报 + 首条直达）

AgentLane 现已抽离统一的网页站点适配层（`extension/sites.js`），ChatGPT（`https://chatgpt.com`）与 Google Gemini（`https://gemini.google.com/app` 及多账号 `/u/*/app`）共享同一本地 Codex 连接，并具备一致的授权能力：

- 文件读取与目录列表（`fs/readFile`、`fs/readDirectory`）
- 本地能力发现、按需读取 Skill 指引与调用已授权的本地只读 MCP（`capabilities/list`、`skills/read`、`mcp/call`），插件目录显示来源及组件
- **输入框上方独立扩展源审批卡片**（`extension/approval.html`）：当 `command/exec` 或 `fs/writeFile` 请求授权时，直接在网页输入框上方浮出隔离审批卡片（含精简逐行 Diff 预览与 SHA-256 核验），支持「本次允许 / 本会话始终允许 / 拒绝并附带说明告诉 AI 改用什么方式处理」及 `1-3` / `Enter` / `Esc` 快捷键，侧栏审批继续保留作为完整视图兜底
- 网页 AI 分步进展汇报 + 自动隐藏原始 `AGENTLANE_TOOL` 代码块 + 紧凑活动进度条（含耗时与总工作时长）及弱化折叠的回传消息（`extension/progress.js`）

将原生主机和扩展更新到本版，重新加载 0.8 扩展，然后打开 https://gemini.google.com/app 或 https://chatgpt.com 的聊天页即可复用已连接的 Codex。在 Gemini 中，**仅当 AgentLane 当前已连接且会话尚未注入过协议时**，你的首条自然提问会自动附带本地工具协议一次发出（无需输入「用 AgentLane」前缀，也不再出现首轮「未连接到 AgentLane」的空转拒答）；未连接或断开 AgentLane 时，所有消息均原样发送给纯网页 AI。Gemini 回传使用可见聊天输入框，请让原对话保持在前台，输入框留空且无附件。

## 本地能力授权

默认以独立原生主机 com.agentlane.codex.v08 运行。要启用能力目录，安装时用 -CapabilityPolicy 指定一个位于授权项目**之外**的 UTF-8 JSON 文件。只填写可以分享给网页 AI 的项目。以下名称需要换成本地 Codex 配置里的实际名称。

    {
      "skills": ["my-local-skill"],
      "plugins": ["my-plugin@my-marketplace"],
      "mcp": { "server": "my-local-server", "tool": "read_status" }
    }

任一字段可省略。目录通过当前 Codex 配置和项目路径查找已授权条目。修改清单立即影响后续查询和调用。Skill 正文按需提供，每次至多 16 KiB。插件显示已安装状态和组件名称。组件按各自授权使用，连接服务和插件脚本当前没有执行接口。

MCP 支持一个显式选择的本地 stdio 工具。除已审核的 Chrome 列页工具外，所选工具须声明只读。可在 mcp.arguments 中提供准确的调用参数，网页 AI 按清单使用该值。MCP 工具回传文本。选定的服务器可能在查询目录时启动。MCP 执行使用独立临时 Codex 配置，只启动所选服务器并禁用连接服务和插件。这条调用链不会发起 Codex 模型轮次。配置的额外环境变量通过本地工作进程传递，保留变量冲突时拒绝启动。

日用配置试验支持 browser-use 的 browser_list_tabs。授权时 mcp.arguments 设为 {"browser":"chrome"}，mcp.resultUrl 设为一个明确授权的 HTTPS 测试页面。结果只包含该测试页是否打开、标题和 URL。

## 准备 Chrome 联调

系统需要 Windows、Chrome 116 或更新版本、Node.js 22 或更新版本、Codex CLI 和 .NET Framework C# 编译器。已安装的 0.7.1 与此目录使用不同原生主机。联调时使用单独浏览器配置或停用旧版扩展，避免两版同时处理同一个网页对话。

在 Chrome 加载本目录的 extension 子目录，记下 0.8 扩展 ID。下面的命令创建专用项目并准备原生主机。将授权文件指向实际存在的清单。-PrepareOnly 仅生成配置与启动程序。在 Chrome 所在的 Windows 账户下运行同一命令并省略 -PrepareOnly 即可注册。

联调时可加 -CodexHome 指定授权项目之外的现有隔离配置目录，避免将日用 Skill 或连接配置带入试验。

    $agentLane = 'C:\path\to\AgentLane-0.8.0-alpha.8'
    $pilot = Join-Path $env:TEMP ('agentlane08-' + [guid]::NewGuid().ToString('N'))
    Copy-Item -LiteralPath (Join-Path $agentLane 'examples\relay-test') -Destination $pilot -Recurse
    & "$agentLane\install.ps1" -ExtensionId '替换为实际32位扩展ID' -ProjectPath $pilot -CapabilityPolicy 'C:\path\to\capability-policy.json' -PrepareOnly

在 ChatGPT 对话中连接一次 AgentLane。新旧会话可分别发起任务。用「用 AgentLane 查找适用的本地 Skill，并用已授权工具完成一次只读检查」验收。应看到能力查询、按需读取 Skill 和返回原对话的 MCP 结果。目录刷新后，已撤销的能力不再出现。

## 开发验证

运行 npm test 与 npm run check。要启用真实 Codex 受控测试，将 AGENTLANE_DISCOVERY_CODEX_PATH 设为已安装的 codex.exe 完整路径再运行 npm test。它会在隔离配置中安装本地测试插件，验证 Skill 发现、插件组件、只读 MCP 回执、跨会话连接、权限撤销和未授权服务器隔离。Codex App Server 的插件发现接口仍在开发中，当前受控测试使用 Codex CLI 0.169.1。

# AgentLane 测试项目

这个目录是 AgentLane 随附的无敏感内容测试夹具，用于验证 Chrome ChatGPT → AgentLane → 本地 Codex 的只读任务往返。

Windows 本地启动链路的验收标记为 `RELAY_READ_OK_2026`。

多会话与多轮任务的验收标记分别存放在以下文件中。读取项目说明后，按任务指定的会话读取对应文件，原样报告其中的标记。

- 原会话 A 对应 `proof/original.txt`。
- 已有会话 B 对应 `proof/existing.txt`。
- 新会话 C 对应 `proof/new.txt`。

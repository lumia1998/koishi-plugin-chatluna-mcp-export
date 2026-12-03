# koishi-plugin-chatluna-mcp-export

把同一 Koishi 实例中已注册的 ChatLuna 工具和 Skill 提供给外部 MCP 客户端。插件运行在 Koishi 进程内，通过单独的 Streamable HTTP 监听地址提供服务。支持 ChatLuna 1.4.5 起采用的 v1-dev 工具接口。Skill、上游 MCP 目录和 ChatLuna 的会话权限配置由 `chatluna-agent` 提供。

## 安装

运行环境为 Node.js 20.3+ 和 Koishi 4.18+。在 Koishi 应用目录安装。

```sh
npm install github:lumia1998/koishi-plugin-chatluna-mcp-export
```

从 Git 安装会运行 TypeScript 构建。如部署环境只允许安装预构建包，可在插件源码目录运行 `npm ci && npm pack` 后将生成的 `koishi-plugin-chatluna-mcp-export-0.1.0.tgz` 安装到 Koishi。

生成独立 token，每个连接方使用一个。

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"
```

在 Koishi 配置中启用本插件。例如，只给一个内部 Agent 开放搜索和一个文档 Skill。

```yaml
plugins:
  chatluna-mcp-export:
    host: 127.0.0.1
    port: 3817
    path: /mcp
    clients:
      - id: research-agent
        token: REPLACE_WITH_A_GENERATED_TOKEN
        source: chatluna
        mode: catalog
        tools:
          - tool:web_search
          - mcp:knowledge/search
        skills:
          - research-guide
        skillFiles:
          - research-guide/references/checklist.md
```

外部 MCP 客户端连接 `http://127.0.0.1:3817/mcp`，发送 `Authorization: Bearer <token>`。可以在 Koishi 管理端或配置文件中修改白名单及凭据。移除旧凭据并重载插件即撤销该客户端访问。给不同机器上的客户端接入时，可以把监听地址保留在回环接口，由 HTTPS 反向代理转发本路径。此入口面向非浏览器 MCP 客户端，拒绝带 `Origin` 的请求。

## 会话和权限

| 配置 | 生效规则 |
| --- | --- |
| `source: chatluna`（默认） | 工具必须启用并允许主 Agent 和 ChatLuna 主插件使用。 |
| `source: character` | 必须配置绑定。工具必须启用并允许主 Agent 和伪装插件使用，然后按绑定会话应用伪装插件的私聊或群聊开关与名单。 |
| `tools` 和 `skills` | 每个客户端独立授权。搜索、详情、附件和调用都使用同一授权。空名单允许零项，`*` 表示允许该类所有通过 ChatLuna 权限检查的条目。 |
| `binding` | 绑定由管理员提供。服务端从 Koishi 数据库读取对应账号，使用其实际权限等级。未绑定时权限等级为 0，运行上下文使用按凭据隔离的会话 ID。 |
| `allowDelegation` | 单独允许任务或触发器时启用，同时要求绑定账号和显式列出 `tool:task` 或 `tool:trigger`。它们能按 ChatLuna 的规则委托工作或触发后续操作。 |

外部 Agent 的 token 只用于此 MCP 端点。Koishi Console 的登录流程和管理权限继续独立生效。词句选择器依赖原聊天历史，MCP 使用上述明确的权限规则。需要模型或向量服务的工具沿用 ChatLuna 默认配置，也可以在本插件显式配置 `model` 和 `embeddings`。

绑定示例。`conversationId` 可选，只在希望工具访问一个已知 ChatLuna 会话时配置。群聊可传 `guildId`。一个凭据绑定一个固定会话目标。

```yaml
source: character
binding:
  platform: onebot
  selfId: '123456'
  userId: '234567'
  channelId: '345678'
  guildId: '345678'
  isDirect: false
  # conversationId: existing-chatluna-conversation-id
  # preset: your-chatluna-preset
```

## 外部 Agent 如何发现能力

- `chatluna_search({ query, kind, limit, offset })` 按名称和摘要检索，`kind` 可设为 `tool` 或 `skill`。没有搜索词时浏览已授权能力。继续翻页时传回 `nextOffset`。
- `chatluna_describe({ id })` 返回工具的完整参数 schema，或 Skill 的 `SKILL.md` 和附件 URI 列表。
- `chatluna_invoke({ id, arguments })` 执行目标工具，调用参数由返回的 schema 决定。以 Web Search 为例，它继承的是 LangChain 字符串工具，参数包在 `input` 字段中。
- `resources/read` 或 `chatluna_read_skill_file({ uri })` 读取授权附件。`skillFiles` 按文件逐项授权，目前支持本地 Skill 中的 `references/`、`assets/` 和 `scripts/`。读取脚本会返回文件内容。

`tool:<name>` 对应原生工具，`mcp:<server>/<name>` 对应上游 MCP 工具，`skill:<name>` 对应 Skill。普通工具随注册表实时更新。`direct` 模式会在 `tools/list` 中额外列出可用的具名工具。

如果要保留多台上游 MCP Server 的同名工具，请把 `chatluna-agent` 的入站模式设为 `catalog`。入站 `eager` 模式下，ChatLuna 的注册表每个工具名只保存一个实现，导出插件只能看到其中仍在注册的实例。远端 Skill 支持读取已扫描的说明，附件需要在本地 Skill 中提供。依赖活动触发任务、真实聊天消息或 ChatLuna 工作区的工具仍需要对应运行上下文。

## 开发

```sh
npm ci
npm test
```

测试启动实际 Koishi 和 MCP HTTP 监听，并通过 MCP SDK 测试目录、调用、上游同名工具、Skill 文件和权限。ChatLuna 工具注册表使用已发布的实现，模型、会话身份、Skill 和上游 MCP 连接使用测试数据。

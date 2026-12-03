# koishi-plugin-chatluna-mcp-export

把同一 Koishi 实例中已注册的 ChatLuna 工具和 Skill 提供给外部 MCP 客户端。插件把 Streamable HTTP 挂载到 Koishi 的现有 HTTP 服务，默认路径为 `/mcp`。支持 ChatLuna 1.4.5 起采用的 v1-dev 工具接口。Skill、上游 MCP 目录和 ChatLuna 的会话权限配置由 `chatluna-agent` 提供。

## 连接 MCP

在运行 Node.js 20.3+ 和 Koishi 4.18+ 的应用中安装插件。Koishi 需要启用服务器服务，控制台部署通常已经启用。使用本地构建时，在 Koishi 应用目录安装生成的 `.tgz` 文件。

1. 在插件设置里填入一个至少 32 字符的随机访问令牌。
2. 工具范围默认是「仅网页搜索」。已启用 ChatLuna 搜索服务时，可以直接用来测试。需要开放更多工具时，选择「按 ChatLuna 权限开放工具」。
3. 在 MCP 客户端填入 Koishi 地址加 `/mcp`，并发送 `Authorization: Bearer <token>`。Koishi 使用 5140 端口时，地址例如 `http://127.0.0.1:5140/mcp`。从另一台机器访问时，使用那台机器能访问的 Koishi 地址。

生成令牌可以用以下命令。

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"
```

对应的最简 Koishi 配置如下。

```yaml
plugins:
  chatluna-mcp-export:
    token: REPLACE_WITH_A_GENERATED_TOKEN
```

使用 HTTPS 反代时，使用现有 Koishi 的反代地址，并确保 `/mcp` 也转发给 Koishi。MCP 入口面向非浏览器客户端，拒绝带 `Origin` 的请求。更换令牌并重载插件即可撤销旧凭据。

### 高级设置

只有要限定工具名单、开放 Skill、自定义路径或区分多个 Agent 时，才需要展开高级设置。示例为主令牌显式授权两个工具和一个 Skill，并为另一个 Agent 配置独立令牌。

```yaml
plugins:
  chatluna-mcp-export:
    token: REPLACE_WITH_A_GENERATED_TOKEN
    advanced:
      tools:
        - tool:web_search
        - mcp:knowledge/search
      skills:
        - research-guide
      skillFiles:
        - research-guide/references/checklist.md
      clients:
        - id: docs-agent
          token: REPLACE_WITH_ANOTHER_GENERATED_TOKEN
          tools:
            - tool:web_search
```

`advanced.tools` 填了名单时，主令牌使用该名单。`advanced.clients` 中的每个客户端使用自己填写的权限。高级设置也可调整 `path` 和 `timeoutMs`。

从 0.1.0 升级时，已有的 `clients`、`path` 和 `timeoutMs` 会继续生效。连接地址换成 Koishi 的端口。旧的 `host`、`port`、`model` 和 `embeddings` 可以从配置中删去。

## 会话和权限

| 配置 | 生效规则 |
| --- | --- |
| `source: chatluna`（默认） | 工具必须启用并允许主 Agent 和 ChatLuna 主插件使用。 |
| `source: character` | 必须配置绑定。工具必须启用并允许主 Agent 和伪装插件使用，然后按绑定会话应用伪装插件的私聊或群聊开关与名单。 |
| `tools` 和 `skills` | 每个客户端独立授权。搜索、详情、附件和调用都使用同一授权。空名单允许零项，`*` 表示允许该类所有通过 ChatLuna 权限检查的条目。 |
| `binding` | 绑定由管理员提供。服务端从 Koishi 数据库读取对应账号，使用其实际权限等级。未绑定时权限等级为 0，运行上下文使用按凭据隔离的会话 ID。 |
| `allowDelegation` | 单独允许任务或触发器时启用，同时要求绑定账号和显式列出 `tool:task` 或 `tool:trigger`。它们能按 ChatLuna 的规则委托工作或触发后续操作。 |

外部 Agent 的 token 只用于此 MCP 端点。Koishi Console 的登录流程和管理权限继续独立生效。词句选择器依赖原聊天历史，MCP 使用上述明确的权限规则。需要模型或向量服务的工具直接沿用 ChatLuna 的默认配置。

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

测试通过实际 Koishi HTTP 服务在同一端口访问普通路由和 MCP，并验证旧配置、插件卸载、MCP 目录、工具调用与权限。ChatLuna 工具注册表使用已发布的实现，模型、会话身份、Skill 和上游 MCP 连接使用测试数据。

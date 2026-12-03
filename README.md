# koishi-plugin-chatluna-mcp-export

把同一 Koishi 实例中已注册的 ChatLuna 工具和 Skill 提供给外部 MCP 客户端。插件把 Streamable HTTP 挂载到 Koishi 的现有 HTTP 服务，默认路径为 `/mcp`。支持 ChatLuna 1.4.5 起采用的 v1-dev 工具接口。Skill、上游 MCP 目录和 ChatLuna 的会话权限配置由 `chatluna-agent` 提供。

## 连接 MCP

在运行 Node.js 20.3+ 和 Koishi 4.18+ 的应用中，打开 Koishi 插件市场，搜索并安装 `chatluna-mcp-export`。也可以在 Koishi 应用目录运行 `npm install koishi-plugin-chatluna-mcp-export`，再到控制台启用插件。Koishi 需要启用服务器服务，控制台部署通常已经启用。

1. 在插件设置的「客户端」里添加一项，填写标识和至少 32 字符的随机访问令牌。
2. 在这个客户端的工具名单里填写要授权的工具。已安装 ChatLuna 搜索服务时，可以用 `tool:web_search` 测试。`*` 表示开放这个客户端能通过 ChatLuna 权限检查的工具。
3. 在外部 Agent 里添加一个 Streamable HTTP MCP 服务。地址使用 Agent 能访问的 Koishi 地址，路径默认是 `/mcp`。同一台机器可以使用 `http://127.0.0.1:5140/mcp`，局域网内其他机器要填写 Koishi 所在机器的地址。

### 接入 Claude Code

把示例地址换成 Claude Code 能访问的 Koishi 地址，将 `YOUR_RANDOM_TOKEN` 替换为 Koishi 中设置的同一条令牌，并保留 `Bearer ` 前缀。

```sh
claude mcp add --transport http chatluna http://10.1.2.30:5140/mcp --header "Authorization: Bearer YOUR_RANDOM_TOKEN"
```

用 `claude mcp add-json chatluna` 时，传入下面这个单服务 JSON 对象。

```json
{
  "type": "http",
  "url": "http://10.1.2.30:5140/mcp",
  "headers": {
    "Authorization": "Bearer YOUR_RANDOM_TOKEN"
  }
}
```

手动编辑项目的 `.mcp.json` 时，把同一个对象放到 `mcpServers.chatluna` 下。 [Claude Code 的 MCP 配置文档](https://code.claude.com/docs/en/mcp#add-mcp-servers-from-json-configuration)

在 Claude Code 中运行 `/mcp` 查看连接状态。如果返回 HTTP 401，检查两边的令牌是否一致，以及请求头值是否以 `Bearer ` 开头。

### Koishi 配置示例

可以在客户端配置项旁打开[随机字符串生成器](https://www.jyshare.com/front-end/9111/)，或用以下命令生成令牌。

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"
```

对应的最简 Koishi 配置如下。

```yaml
plugins:
  chatluna-mcp-export:
    advanced:
      clients:
        - id: research
          token: REPLACE_WITH_A_GENERATED_TOKEN
          tools:
            - tool:web_search
```

使用 HTTPS 反代时，使用现有 Koishi 的反代地址，并确保 `/mcp` 也转发给 Koishi。MCP 入口面向非浏览器客户端，拒绝带 `Origin` 的请求。更换令牌并重载插件即可撤销旧凭据。

### 静默执行

MCP 工具的返回值只交给调用方，插件不会把它转发到 QQ。已经绑定私聊或群聊的客户端仍使用该会话及账号权限，包括工具的私聊、群聊限制。未绑定账号的客户端使用等级 0。工具主动发送的文件、消息或其他操作仍按工具本身的逻辑执行。

### 旧配置

已经设置的客户端仍在控制台的「客户端」里。旧版顶层令牌及其工具范围、旧版 QQ 绑定、共享工具和 Skill 名单、附件、路径和超时均按原来的配置生效，可在 `koishi.yml` 中维护。升级后原先设为 `catalog` 的客户端也会直接列出授权工具。

## 会话和权限

| 配置 | 生效规则 |
| --- | --- |
| `source: chatluna`（默认） | 工具必须启用并允许主 Agent 和 ChatLuna 主插件使用。 |
| `source: character` | 必须配置绑定。工具必须启用并允许主 Agent 和伪装插件使用，然后按绑定会话应用伪装插件的私聊或群聊开关与名单。 |
| `tools` 和 `skills` | 每个客户端独立授权。工具列表、搜索、详情、附件和调用都使用同一授权。空名单允许零项，`*` 表示允许该类所有通过 ChatLuna 权限检查的条目。客户端省略 `skills` 时默认使用 `*`。 |
| `binding` | 绑定由管理员提供。服务端从 Koishi 数据库读取对应账号，使用其实际权限等级。绑定时填写机器人、用户和私聊或群聊频道。 |
| `allowDelegation` | 单独允许任务或触发器时启用，同时要求绑定账号和显式列出 `tool:task` 或 `tool:trigger`。它们能按 ChatLuna 的规则委托工作或触发后续操作。 |

外部 Agent 的 token 只用于此 MCP 端点。Koishi Console 的登录流程和管理权限继续独立生效。词句选择器依赖原聊天历史，MCP 使用上述明确的权限规则。需要模型或向量服务的工具直接沿用 ChatLuna 的默认配置。

下例是 `advanced.clients` 里的完整会话绑定。`conversationId` 可选，只在希望工具访问一个已知 ChatLuna 会话时配置。群聊可传 `guildId`。一个凭据绑定一个固定会话目标。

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

MCP 客户端连接后，`tools/list` 会直接列出该客户端有权使用且提供有效参数定义的工具。Agent 可按名称调用，Skill 正文和附件可通过以下入口读取。已有客户端也可以继续使用这些入口调用工具。

- `chatluna_search({ query, kind, limit, offset })` 按名称和摘要检索，`kind` 可设为 `tool` 或 `skill`。没有搜索词时浏览已授权能力。继续翻页时传回 `nextOffset`。
- `chatluna_describe({ id })` 返回工具的完整参数 schema，或 Skill 的 `SKILL.md` 和附件 URI 列表。
- `chatluna_invoke({ id, arguments })` 执行目标工具，调用参数由返回的 schema 决定。以 Web Search 为例，它继承的是 LangChain 字符串工具，参数包在 `input` 字段中。
- `resources/read` 或 `chatluna_read_skill_file({ uri })` 读取授权附件。`skillFiles` 按文件逐项授权，目前支持本地 Skill 中的 `references/`、`assets/` 和 `scripts/`。读取脚本会返回文件内容。

在目录入口里，`tool:<name>` 对应原生工具，`mcp:<server>/<name>` 对应上游 MCP 工具，`skill:<name>` 对应 Skill。普通工具随注册表实时更新。

Skill 正文从 Koishi 工作目录下的 `./data/chatluna/skills/<目录>/SKILL.md` 读取。ChatLuna Agent 负责发现 Skill 并提供权限配置。客户端可通过 `skills` 指定名称或用空名单关闭读取。附件需在 `skillFiles` 中单独授权。

如果要保留多台上游 MCP Server 的同名工具，请把 `chatluna-agent` 的入站模式设为 `catalog`。入站 `eager` 模式下，ChatLuna 的注册表每个工具名只保存一个实现，导出插件只能看到其中仍在注册的实例。依赖活动触发任务、真实聊天消息或 ChatLuna 工作区的工具仍需要对应运行上下文。

## 开发

```sh
npm ci
npm test
```

测试通过实际 Koishi HTTP 服务访问 MCP，并验证旧配置、目录、工具调用以及绑定会话时的权限和静默回复。ChatLuna 工具注册表使用已发布的实现，模型、会话身份、Skill 和上游 MCP 连接使用测试数据。

import { Schema } from 'koishi'
import type { ClientConfig, Config as PluginConfig } from './types'

const toolList = Schema.array(Schema.string()).default([])
    .description('工具名单。填写工具 ID，例如 tool:web_search、mcp:knowledge/search。* 表示按 ChatLuna 权限开放。')
const skillList = Schema.array(Schema.string()).default([])
    .description('允许读取的 Skill 名称。默认的 * 表示允许读取 data/chatluna/skills 中符合权限的 Skill。')
const fileList = Schema.array(Schema.string()).default([])
    .description('允许读取的 Skill 附件，例如 research-guide/references/checklist.md。')

const binding = Schema.object({
    platform: Schema.string().required().description('平台名称，例如 onebot。'),
    selfId: Schema.string().required().description('机器人账号 ID。'),
    userId: Schema.string().required().description('允许代表的用户 ID。'),
    channelId: Schema.string().required().description('私聊或群聊的会话频道 ID。'),
    guildId: Schema.string().description('群组 ID。'),
    isDirect: Schema.boolean().required().description('绑定私聊时打开此开关。'),
    conversationId: Schema.string().description('现有 ChatLuna 会话 ID，留空时使用独立会话。'),
    preset: Schema.string().description('会话使用的 ChatLuna 预设。')
}).collapse().description('绑定 Koishi 账号')

const clients: Schema<ClientConfig[]> = Schema.array(Schema.object({
    id: Schema.string().required().description('给这个客户端起一个唯一标识，例如 research。'),
    token: Schema.string().min(32).role('secret').required()
        .description('这个客户端专用的访问令牌，至少 32 个字符。[生成随机字符串](https://www.jyshare.com/front-end/9111/) Claude Code 的 `headers.Authorization` 填 `Bearer <令牌>`，其中 `<令牌>` 替换为这里的值。单服务 JSON 示例见插件使用说明。'),
    mode: Schema.union(['catalog', 'direct']).hidden(),
    source: Schema.union([
        Schema.const('chatluna').description('ChatLuna 主插件'),
        Schema.const('character').description('伪装插件')
    ]).default('chatluna').description('沿用哪一组 ChatLuna 权限。伪装插件需要绑定会话。'),
    tools: toolList,
    skills: skillList.default(['*']),
    skillFiles: fileList,
    binding: Schema.union([
        Schema.const(null).description('不绑定账号'),
        binding
    ]).default(null).description('沿用此账号及会话的权限。调用结果只返回给 MCP 客户端。'),
    allowDelegation: Schema.boolean().default(false).hidden()
}).collapse()).default([]).description('为不同 Agent 配置独立令牌和权限。')

const path = Schema.string().description('MCP 路径，默认 /mcp，与 Koishi 控制台共用端口。')
const timeout = Schema.natural().min(1000).max(600000).description('工具调用超时，单位毫秒，默认 60000。')

export const Config: Schema<PluginConfig> = Schema.object({
    advanced: Schema.object({
        clients,
        path: path.hidden(),
        timeoutMs: timeout.hidden(),
        tools: toolList.hidden(),
        skills: skillList.hidden(),
        skillFiles: fileList.hidden()
    }),
    token: Schema.string().role('secret').default('').hidden().description(
        '**访问令牌** · 填入至少 32 个字符的随机令牌。客户端连接 /mcp 时使用同一个令牌。'
    ),
    toolAccess: Schema.union([
        Schema.const('search').description('仅网页搜索'),
        Schema.const('all').description('按 ChatLuna 权限开放工具')
    ]).default('search').hidden().description('**工具范围** · 初次连接可先用网页搜索测试。'),
    qq: Schema.object({
        bot: Schema.string().pattern(/^\d*$/).description('机器人 QQ 号。'),
        user: Schema.string().pattern(/^\d*$/).description('使用者 QQ 号。工具权限取自此账号。'),
        group: Schema.string().pattern(/^\d*$/).description('可选。填群号绑定群聊，留空绑定私聊。')
    }).hidden(),
    path: path.hidden(),
    timeoutMs: timeout.hidden(),
    clients: clients.hidden()
}).description('MCP 连接设置')

import { createHash, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type {} from '@koishijs/plugin-server' with { "resolution-mode": "require" }
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import type { Context } from 'koishi'
import { Catalog, addHandlers } from './catalog'
import type { ClientConfig, Config, ExportContext } from './types'

export { Config } from './config'
export const name = 'chatluna-mcp-export'
export const inject = { required: ['chatluna', 'server'], optional: ['chatluna_agent', 'database'] }
export const usage = `### 接入 Claude Code

在「客户端」里添加一项，设置至少 32 个字符的随机令牌。把示例地址换成 Claude Code 能访问的 Koishi 地址，并将 \`YOUR_RANDOM_TOKEN\` 替换为刚设置的令牌。

\`\`\`sh
claude mcp add --transport http chatluna http://10.1.2.30:5140/mcp --header "Authorization: Bearer YOUR_RANDOM_TOKEN"
\`\`\`

用 \`claude mcp add-json chatluna\` 时，传入下面这个单服务 JSON 对象。

\`\`\`json
{
  "type": "http",
  "url": "http://10.1.2.30:5140/mcp",
  "headers": {
    "Authorization": "Bearer YOUR_RANDOM_TOKEN"
  }
}
\`\`\`

手动编辑项目的 \`.mcp.json\` 时，把同一个对象放到 \`mcpServers.chatluna\` 下。`

const maxBodySize = 1024 * 1024

async function readBody(req: IncomingMessage) {
    const chunks: Buffer[] = []
    let size = 0
    if (Number(req.headers['content-length']) > maxBodySize) return
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length
        if (size > maxBodySize) return
        chunks.push(chunk)
    }
    return Buffer.concat(chunks, size).toString('utf8')
}

function digest(value: string) {
    return createHash('sha256').update(value).digest()
}

export function apply(ctx: Context, config: Config) {
    const advanced = config.advanced
    const path = advanced?.path || config.path || '/mcp'
    const timeout = advanced?.timeoutMs ?? config.timeoutMs ?? 60000
    if (!/^\/(?:[A-Za-z0-9_.~-]+\/)*[A-Za-z0-9_.~-]+$/.test(path)) {
        throw new Error('请将 MCP 路径设置为 /mcp 这样的绝对路径。')
    }

    const profiles = [...(advanced?.clients?.length ? advanced.clients : config.clients ?? [])]
    const { bot, user, group } = config.qq ?? {}
    const hasBinding = !!(bot || user || group)
    if (hasBinding && (!config.token || !bot || !user)) {
        throw new Error('绑定 QQ 时，请填写访问令牌、机器人 QQ 号和使用者 QQ 号。')
    }

    if (config.token) {
        const tools = advanced?.tools?.length
            ? advanced.tools
            : config.toolAccess === 'all' ? ['*'] : ['tool:web_search']
        profiles.push({
            id: 'default', token: config.token, tools,
            skills: advanced?.skills ?? [], skillFiles: advanced?.skillFiles,
            binding: bot && user ? {
                platform: 'onebot',
                selfId: bot,
                userId: user,
                channelId: group || 'private:' + user,
                guildId: group || undefined,
                isDirect: !group
            } : undefined
        })
    }

    const ids = new Set<string>()
    const tokens = new Set<string>()
    const clients = profiles.map((client: ClientConfig) => {
        const token = digest(client.token)
        const hex = token.toString('hex')
        if (!/^[A-Za-z0-9_-]{1,80}$/.test(client.id) ||
            ids.has(client.id) || !/^[\x21-\x7E]{32,}$/.test(client.token) || tokens.has(hex)) {
            throw new Error('请为每个 MCP 客户端填写不同的标识和令牌，令牌须至少 32 个字符。')
        }
        if (client.source === 'character' && !client.binding) {
            throw new Error('使用伪装插件权限的 MCP 客户端需要绑定 Koishi 会话。')
        }
        ids.add(client.id)
        tokens.add(hex)
        return { client, token }
    })

    const logger = ctx.logger(name)
    const handler: Parameters<Context['server']['all']>[1] = async (http) => {
        http.respond = false
        const { req, res } = http
        res.setHeader('Cache-Control', 'no-store')
        if (req.headers.origin !== undefined) {
            res.writeHead(403).end()
            return
        }
        const auth = /^Bearer ([\x21-\x7E]+)$/i.exec(req.headers.authorization ?? '')
        const candidate = auth && digest(auth[1])
        const profile = candidate && clients.find(({ token }) => timingSafeEqual(token, candidate))
        if (!profile) {
            res.writeHead(401, { 'WWW-Authenticate': 'Bearer' }).end()
            return
        }
        if (req.method !== 'POST') {
            res.writeHead(405, { Allow: 'POST' }).end()
            return
        }

        let body: unknown
        try {
            const request = http.request as typeof http.request & { rawBody?: string }
            const text = request.rawBody ?? (request.body === undefined
                ? await readBody(req) : JSON.stringify(request.body))
            if (text === undefined || Buffer.byteLength(text) > maxBodySize) {
                res.writeHead(413, { Connection: 'close' }).end()
                return
            }
            body = JSON.parse(text)
            if (body === null) throw new Error('Invalid request')
        } catch {
            res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({
                jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON request' }
            }))
            return
        }

        const transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: undefined,
            enableJsonResponse: true
        })
        const server = new Server({ name, version: '0.1.4' },
            { capabilities: { tools: {}, resources: {} } })
        const catalog = new Catalog(ctx as ExportContext, profile.client)
        const controller = new AbortController()
        res.once('close', () => {
            controller.abort()
            void server.close().catch(() => {})
        })
        catalog.signal = controller.signal
        addHandlers(server, catalog, timeout)
        try {
            await server.connect(transport)
            await transport.handleRequest(req, res, body)
        } catch {
            logger.warn('MCP transport request failed for %s', profile.client.id)
            if (!res.headersSent) res.writeHead(500).end()
            else if (!res.writableEnded) res.end()
        }
    }

    // Keep authentication and the MCP body limit ahead of Koishi's shared body parser.
    ctx.server.all(path, Object.assign(handler, { [Symbol.for('noParseBody')]: true }))
}

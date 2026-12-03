import { createHash, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage } from 'node:http'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { Schema, type Context } from 'koishi'
import { Catalog, addHandlers } from './catalog'
import type { ClientConfig, Config as PluginConfig, ExportContext } from './types'

export const name = 'chatluna-mcp-export'
export const inject = { required: ['chatluna'], optional: ['chatluna_agent', 'database'] }

const binding = Schema.object({
    platform: Schema.string().required(),
    selfId: Schema.string().required(),
    userId: Schema.string().required(),
    channelId: Schema.string().required(),
    guildId: Schema.string(),
    isDirect: Schema.boolean().required(),
    conversationId: Schema.string(),
    preset: Schema.string()
})

export type Config = PluginConfig

export const Config: Schema<Config> = Schema.object({
    host: Schema.string().default('127.0.0.1'),
    port: Schema.natural().min(1).max(65535).default(3817),
    path: Schema.string().default('/mcp'),
    timeoutMs: Schema.natural().min(1000).max(600000).default(60000),
    model: Schema.string().default(''),
    embeddings: Schema.string().default(''),
    clients: Schema.array(Schema.object({
        id: Schema.string().required(),
        token: Schema.string().min(32).role('secret').required(),
        mode: Schema.union(['catalog', 'direct']).default('catalog'),
        source: Schema.union(['chatluna', 'character']).default('chatluna'),
        tools: Schema.array(Schema.string()).default([]),
        skills: Schema.array(Schema.string()).default([]),
        skillFiles: Schema.array(Schema.string()).default([]),
        binding: Schema.union([Schema.const(null), binding]).default(null),
        allowDelegation: Schema.boolean().default(false)
    })).required()
})

async function readBody(req: IncomingMessage) {
    const maxBytes = 1024 * 1024
    const chunks: Buffer[] = []
    let size = 0
    if (Number(req.headers['content-length']) > maxBytes) return
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length
        if (size > maxBytes) return
        chunks.push(chunk)
    }
    return Buffer.concat(chunks, size).toString('utf8')
}

function digest(value: string) {
    return createHash('sha256').update(value).digest()
}

export function apply(ctx: Context, config: Config) {
    const ids = new Set<string>()
    const tokens = new Set<string>()
    if (!/^\/(?:[A-Za-z0-9_.~-]+\/)*[A-Za-z0-9_.~-]+$/.test(config.path)) {
        throw new Error('Set path to an absolute HTTP path such as /mcp.')
    }
    if (!config.clients.length) throw new Error('Configure at least one MCP client.')
    const clients = config.clients.map((client: ClientConfig) => {
        const token = digest(client.token)
        const hex = token.toString('hex')
        if (!/^[A-Za-z0-9_-]{1,80}$/.test(client.id) || ids.has(client.id) ||
            !/^[\x21-\x7E]{32,}$/.test(client.token) || tokens.has(hex)) {
            throw new Error('MCP clients need unique IDs and unique tokens of at least 32 characters.')
        }
        if (client.source === 'character' && !client.binding) {
            throw new Error('A character MCP client requires an explicit Koishi session binding.')
        }
        ids.add(client.id)
        tokens.add(hex)
        return { client, token }
    })

    const logger = ctx.logger(name)
    const http = createServer({ requestTimeout: config.timeoutMs, maxHeaderSize: 16 * 1024 },
        async (req, res) => {
            if (req.url !== config.path) {
                res.writeHead(404).end()
                return
            }
            // This endpoint is for non-browser MCP clients.
            if (req.headers.origin !== undefined) {
                res.writeHead(403).end()
                return
            }
            const auth = /^Bearer ([\x21-\x7E]+)$/i.exec(req.headers.authorization ?? '')
            const candidate = digest(auth?.[1] ?? '')
            const profile = clients.find(({ token }) => timingSafeEqual(token, candidate))
            if (!auth || !profile) {
                res.writeHead(401, { 'WWW-Authenticate': 'Bearer', 'Cache-Control': 'no-store' }).end()
                return
            }
            if (req.method !== 'POST') {
                res.writeHead(405, { Allow: 'POST' }).end()
                return
            }

            let body: unknown
            try {
                const text = await readBody(req)
                if (text === undefined) {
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
            const server = new Server({ name: 'chatluna-mcp-export', version: '0.1.0' },
                { capabilities: { tools: {}, resources: {} } })
            const catalog = new Catalog(ctx as ExportContext, config, profile.client)
            addHandlers(server, catalog, config.timeoutMs)
            const controller = new AbortController()
            res.once('close', () => {
                controller.abort()
                void server.close().catch(() => {})
            })
            catalog.signal = controller.signal
            res.setHeader('Cache-Control', 'no-store')
            try {
                await server.connect(transport)
                await transport.handleRequest(req, res, body)
            } catch {
                logger.warn('MCP transport request failed for %s', profile.client.id)
                if (!res.headersSent) res.writeHead(500).end()
                else if (!res.writableEnded) res.end()
            }
        })
    http.on('error', (error) => logger.error('MCP listener failed: %s', error.message))
    ctx.on('ready', () => {
        http.listen(config.port, config.host, () => {
            logger.info('MCP export listening on %s:%s%s', config.host, config.port, config.path)
        })
    })
    ctx.on('dispose', () => {
        http.close()
        http.closeAllConnections()
    })
}

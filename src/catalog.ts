import { createHash, randomUUID } from 'node:crypto'
import { addAbortListener } from 'node:events'
import { open, realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import {
    CallToolRequestSchema, ListResourcesRequestSchema, ListResourceTemplatesRequestSchema,
    ListToolsRequestSchema, ReadResourceRequestSchema, type Tool as McpTool
} from '@modelcontextprotocol/sdk/types.js'
import Ajv, { type ValidateFunction } from 'ajv'
import Ajv2020 from 'ajv/dist/2020.js'
import addFormats from 'ajv-formats'
import { z } from 'zod'
import { zodToJsonSchema } from 'zod-to-json-schema'
import { data, PublicError, result } from './output'
import type {
    Availability, ClientConfig, ExportContext, RegisteredTool, Tool, UserSession
} from './types'

type InputSchema = McpTool['inputSchema']
type Entry =
    | { id: string; kind: 'tool'; name: string; description: string; registry: RegisteredTool }
    | { id: string; kind: 'tool'; name: string; description: string; upstream: string; probe?: boolean }
    | { id: string; kind: 'skill'; name: string; description: string; dir: string }

const search = z.object({
    kind: z.enum(['tool', 'skill']).optional(),
    query: z.string().max(512).default(''),
    limit: z.number().int().min(1).max(20).default(8),
    offset: z.number().int().min(0).max(10000).default(0)
}).strict()
const describe = z.object({ id: z.string().min(1).max(1024) }).strict()
const invoke = describe.extend({ arguments: z.record(z.string(), z.unknown()).default({}) })
const readFile = z.object({ uri: z.string().min(1).max(2048) }).strict()
const helpers = [
    { name: 'chatluna_search', description: 'Search authorized ChatLuna tools or skills. Returns compact candidates and IDs.', inputSchema: schema(search) },
    { name: 'chatluna_describe', description: 'Load the input schema for one tool, or read an authorized skill and its available file links.', inputSchema: schema(describe) },
    { name: 'chatluna_invoke', description: 'Call a ChatLuna tool using its exact ID and the arguments from its input schema.', inputSchema: schema(invoke) },
    { name: 'chatluna_read_skill_file', description: 'Read an authorized skill file by its exact resource URI.', inputSchema: schema(readFile) }
]
const helperNames = new Set([...helpers.map(({ name }) => name), 'search_mcp_tools', 'invoke_mcp_tool', 'skill'])
const validators = new Map<string, ValidateFunction>()

function validate(inputSchema: InputSchema, args: Record<string, unknown>) {
    const key = JSON.stringify(inputSchema)
    let check = validators.get(key)
    if (!check) {
        const dialect = typeof inputSchema.$schema === 'string' ? inputSchema.$schema : ''
        const Engine = dialect.includes('draft-07') ? Ajv : Ajv2020
        const ajv = new Engine({ strict: false, ownProperties: true })
        addFormats(ajv)
        check = ajv.compile(inputSchema)
    }
    validators.delete(key)
    validators.set(key, check)
    if (validators.size > 128) validators.delete(validators.keys().next().value!)
    return check(args)
}
const maxFileSize = 1024 * 1024

function jsonSchema(value: unknown) {
    if (!value || typeof value !== 'object') return value
    if ('_zod' in value) {
        return z.toJSONSchema(value as z.ZodType, { io: 'input', unrepresentable: 'any' })
    }
    return '_def' in value ? zodToJsonSchema(value as Parameters<typeof zodToJsonSchema>[0]) : value
}

function schema(value: unknown): InputSchema {
    const converted = jsonSchema(value)
    if (!converted || typeof converted !== 'object') {
        throw new PublicError('This tool has no exportable object input schema.')
    }
    const type = 'type' in converted ? converted.type : 'object'
    if (type === 'string') {
        const { $schema, ...input } = converted as { $schema?: string; type: string }
        return { type: 'object', ...($schema ? { $schema } : {}), properties: { input }, required: ['input'], additionalProperties: false }
    }
    if (type !== 'object') {
        throw new PublicError('This tool has no exportable object input schema.')
    }
    return { ...converted, type: 'object' }
}

function score(entry: Entry, query: string) {
    const name = entry.name.toLowerCase()
    const text = (entry.id + ' ' + entry.description).toLowerCase()
    return (name === query ? 100 : 0) + (text.includes(query) ? 20 : 0) +
        query.split(/[^\p{L}\p{N}_-]+/u).filter((word) => word && text.includes(word)).length
}

function directName(id: string) {
    const stem = id.replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 42)
    return stem + '_' + createHash('sha256').update(id).digest('hex').slice(0, 12)
}

function resourceUri(name: string, file: string) {
    return 'chatluna://skill/' + encodeURIComponent(name) + '/' + file.split('/').map(encodeURIComponent).join('/')
}

function insideDirectory(root: string, target: string) {
    const path = relative(root, target)
    return !!path && path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path)
}

async function resolveSkillPath(root: string, name: string) {
    const target = await realpath(resolve(root, name)).catch(() => undefined)
    if (target && insideDirectory(root, target)) return target
}

async function readSkillFile(dir: string, name: string) {
    const target = await resolveSkillPath(dir, name)
    if (!target) return
    const handle = await open(target, 'r')
    try {
        const info = await handle.stat()
        if (!info.isFile() || info.size > maxFileSize) return
        const buffer = Buffer.alloc(info.size + 1)
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
        if (bytesRead <= info.size) return buffer.subarray(0, bytesRead)
    } finally {
        await handle.close()
    }
}

export class Catalog {
    signal?: AbortSignal
    private session?: Promise<UserSession | undefined>
    private embeddings?: Promise<{ value: unknown }>

    constructor(
        private readonly ctx: ExportContext,
        private readonly client: ClientConfig
    ) {}

    private get source() {
        return this.client.source ?? 'chatluna'
    }

    private loadSession() {
        this.session ??= this.createSession()
        return this.session
    }

    private async createSession(): Promise<UserSession | undefined> {
        const binding = this.client.binding
        if (!binding) return
        const bot = this.ctx.bots.find((bot) => bot.platform === binding.platform && bot.selfId === binding.selfId)
        const user = bot && await this.ctx.database?.getUser(binding.platform, binding.userId, ['id', 'authority'])
        if (!bot || !user) throw new PublicError('This client’s configured Koishi user or bot is unavailable.')
        const session = bot.session({
            type: 'message',
            platform: binding.platform,
            selfId: binding.selfId,
            timestamp: Date.now(),
            channel: { id: binding.channelId, type: binding.isDirect ? 1 : 0 },
            guild: binding.guildId ? { id: binding.guildId } : undefined,
            user: { id: binding.userId },
            message: { content: '', elements: [] }
        })
        const fields = new Set(['id', 'authority', 'flag', 'permissions', 'locales'] as const)
        await session.observeUser(fields)
        return session as unknown as UserSession
    }

    private allowed(item: Availability, session?: UserSession) {
        if (!item.enabled || !item.main || (session?.user?.authority ?? 0) < (item.authority ?? 0)) return false
        const permissions = this.ctx.chatluna_agent?.permission
        return permissions?.isSessionAllowed(session, this.source, item) ??
            (this.source === 'chatluna' && item.chatlunaEnabled)
    }

    private explicitlyAllows(id: string) {
        const rules = this.client.tools ?? []
        return rules.includes('*') || rules.includes(id)
    }

    private async entries(kind?: Entry['kind']): Promise<Entry[]> {
        const session = await this.loadSession()
        const agent = this.ctx.chatluna_agent
        const platform = this.ctx.chatluna.platform
        const entries: Entry[] = []
        if (kind !== 'skill') {
            const permissions = new Map(agent?.permission.listTools().map((entry) => [entry.name, entry]))
            const registry = platform.getToolRegistry()
            for (const entry of Object.values(registry)) {
                if (helperNames.has(entry.name)) continue
                const id = entry.meta?.isMcp && entry.meta.serverName
                    ? 'mcp:' + entry.meta.serverName + '/' + entry.name
                    : 'tool:' + entry.name
                if (!this.explicitlyAllows(id)) continue
                if ((entry.name === 'task' || entry.name === 'trigger') &&
                    (!session || !this.client.allowDelegation || !this.client.tools?.includes(id))) continue
                const defaults = entry.meta?.defaultAvailability
                const availability = permissions.get(entry.name) ?? {
                    enabled: defaults?.enabled ?? true, main: defaults?.main ?? true,
                    chatlunaEnabled: defaults?.chatluna ?? true, characterEnabled: false, authority: 0
                }
                if (!this.allowed(availability, session)) continue
                const { authorization } = platform.getTool(entry.name)
                if (authorization) {
                    try {
                        if (authorization(session) !== true) continue
                    } catch {
                        // A tool may assume a real Koishi session. Deny that tool without hiding the rest.
                        continue
                    }
                }
                entries.push({ id, kind: 'tool', name: entry.name, description: entry.description ?? '', registry: entry })
            }

            // In catalog mode the platform registers gateways alongside the actual upstream MCP directory.
            if (agent && registry.search_mcp_tools && registry.invoke_mcp_tool) {
                const status = agent.mcp.getStatus()
                const counts = new Map<string, number>()
                for (const item of agent.mcp.listTools()) {
                    counts.set(item.name, (counts.get(item.name) ?? 0) + 1)
                }
                for (const item of Object.values(status.tools)) {
                    if (helperNames.has(item.name)) continue
                    const duplicate = (counts.get(item.name) ?? 0) > 1
                    const servers = duplicate ? Object.keys(status.servers) : [item.server]
                    for (const server of servers) {
                        const id = 'mcp:' + server + '/' + item.name
                        if (!this.explicitlyAllows(id) || entries.some((entry) => entry.id === id)) continue
                        const saved = agent.args?.config?.tool?.items?.[item.name]
                        const allowed = this.allowed({
                            enabled: saved?.enabled ?? true, main: saved?.main ?? true,
                            authority: saved?.authority ?? 0, chatlunaEnabled: saved?.chatluna ?? true,
                            characterEnabled: saved?.character ?? true,
                            characterGroupEnabled: saved?.characterGroup ?? true,
                            characterPrivateEnabled: saved?.characterPrivate ?? true,
                            characterGroupMode: saved?.characterGroupMode ?? 'all',
                            characterPrivateMode: saved?.characterPrivateMode ?? 'all',
                            characterGroupIds: saved?.characterGroupIds ?? [],
                            characterPrivateIds: saved?.characterPrivateIds ?? []
                        }, session)
                        if (!allowed || (!duplicate && !item.enabled)) continue
                        entries.push({
                            id, kind: 'tool', name: item.name, upstream: server,
                            description: duplicate ? '' : (item.description ?? ''), probe: duplicate
                        })
                    }
                }
            }
        }
        const skillNames = this.client.skills ?? ['*']
        if (kind === 'tool' || !skillNames.length || !agent) return entries

        const skillRoot = resolve(this.ctx.baseDir ?? process.cwd(), 'data', 'chatluna', 'skills')
        const realRoot = await realpath(skillRoot).catch(() => undefined)
        if (!realRoot) return entries
        for (const skill of agent.skills.listSkills()) {
            if (!skillNames.includes('*') && !skillNames.includes(skill.name)) continue
            if (skill.remote || !insideDirectory(skillRoot, skill.dir) ||
                skill.shadowedBy || !skill.available || skill.state !== 'ready' ||
                skill.mode === 'off' || !skill.implicitInvocation || !this.allowed(skill, session)) continue
            const dir = await resolveSkillPath(realRoot, relative(skillRoot, skill.dir))
            if (!dir || !await resolveSkillPath(dir, 'SKILL.md')) continue
            entries.push({ id: 'skill:' + skill.name, kind: 'skill', name: skill.name, description: skill.description, dir })
        }
        return entries
    }

    private async createTool(name: string): Promise<Tool> {
        const chatluna = this.ctx.chatluna
        this.embeddings ??= chatluna.createEmbeddings(chatluna.currentConfig?.defaultEmbeddings || '无')
        const embeddings = (await this.embeddings).value
        return chatluna.platform.getTool(name).createTool({ embeddings })
    }

    private async call(tool: Tool, args: Record<string, unknown>, signal: AbortSignal, upstream?: string) {
        const session = await this.loadSession()
        const name = this.ctx.chatluna.currentConfig?.defaultModel
        const model = name && name !== '无' ? (await this.ctx.chatluna.createChatModel(name)).value : undefined
        const requestId = randomUUID()
        const toolMask = upstream ? {
            mode: 'allow',
            allow: [upstream],
            deny: []
        } : undefined
        signal.throwIfAborted()
        const definition = jsonSchema(tool.schema)
        const input = definition && typeof definition === 'object' && 'type' in definition && definition.type === 'string'
            ? args.input
            : { type: 'tool_call', id: requestId, name: tool.name, args }
        const configurable = {
            session, model, preset: this.client.binding?.preset, toolMask,
            agentContext: {
                kind: 'main',
                agentId: 'mcp:' + this.client.id,
                agentName: this.client.id,
                source: this.source,
                requestId,
                conversationId: this.client.binding?.conversationId || 'mcp:' + this.client.id,
                userId: session?.userId,
                channelId: session?.channelId,
                guildId: session?.guildId,
                toolMask
            }
        }
        return await new Promise<unknown>((resolve, reject) => {
            const aborted = addAbortListener(signal, () => reject(signal.reason))
            const invocation = Promise.resolve().then(() => {
                signal.throwIfAborted()
                return tool.invoke(input, { signal, configurable })
            })
            void invocation.then(resolve, reject).finally(() => aborted[Symbol.dispose]())
        })
    }

    private async upstreamDescription(entry: Extract<Entry, { upstream: string }>, signal: AbortSignal) {
        const value = await this.call(await this.createTool('search_mcp_tools'), {
            action: 'schema', server: entry.upstream, tool: entry.name
        }, signal, entry.name)
        const content = result(value).content[0]
        if (content?.type !== 'text') throw new PublicError('Upstream tool unavailable.')
        const metadata = JSON.parse(content.text).result
        if (metadata?.server !== entry.upstream || metadata?.name !== entry.name) {
            throw new PublicError('Upstream tool unavailable.')
        }
        return { description: String(metadata.summary ?? ''), inputSchema: schema(metadata.inputSchema) }
    }

    async search(query: string, kind: Entry['kind'] | undefined, limit: number, offset: number, signal: AbortSignal) {
        const matches = (await this.entries(kind))
            .map((entry) => ({ entry, score: score(entry, query.toLowerCase()) }))
            .filter(({ entry, score }) => score > 0 || ('probe' in entry && entry.probe))
            .sort((a, b) => b.score - a.score || a.entry.id.localeCompare(b.entry.id))
        const results = []
        let seen = 0
        for (const { entry } of matches) {
            signal.throwIfAborted()
            let text = entry.description
            if ('probe' in entry && entry.probe) {
                try { text = (await this.upstreamDescription(entry, signal)).description }
                catch { continue }
                if (!score({ ...entry, description: text }, query.toLowerCase())) continue
            }
            if (seen++ < offset) continue
            if (results.length === limit) return data({ results, nextOffset: offset + limit })
            results.push({ id: entry.id, kind: entry.kind, name: entry.name, description: text.slice(0, 240) })
        }
        return data({ results })
    }

    private async entry(id: string) {
        const entry = (await this.entries(id.startsWith('skill:') ? 'skill' : 'tool')).find((entry) => entry.id === id)
        if (!entry) throw new PublicError('Capability unavailable.')
        return entry
    }

    private async toolDescription(entry: Exclude<Entry, { kind: 'skill' }>, signal: AbortSignal) {
        if ('upstream' in entry) return this.upstreamDescription(entry, signal)
        const tool = await this.createTool(entry.registry.name)
        return { description: tool.description ?? entry.description, inputSchema: schema(tool.schema) }
    }

    async describe(id: string, signal: AbortSignal) {
        const entry = await this.entry(id)
        if (entry.kind === 'tool') return data({ id, kind: entry.kind, ...(await this.toolDescription(entry, signal)) })
        const markdown = (await readSkillFile(entry.dir, 'SKILL.md'))?.toString('utf8')
        if (!markdown) throw new PublicError('Skill unavailable.')
        return data({
            id, kind: entry.kind, name: entry.name, markdown,
            files: this.files(entry)
        })
    }

    async invoke(id: string, args: Record<string, unknown>, signal: AbortSignal) {
        const entry = await this.entry(id)
        if (entry.kind !== 'tool') throw new PublicError('Select a callable tool.')
        const tool = 'registry' in entry ? await this.createTool(entry.registry.name) : undefined
        const inputSchema = tool ? schema(tool.schema) : (await this.toolDescription(entry, signal)).inputSchema
        if (!validate(inputSchema, args)) throw new PublicError('Invalid tool arguments. Load the input schema with chatluna_describe.')
        if (tool) return result(await this.call(tool, args, signal))
        if ('upstream' in entry) {
            const gateway = await this.createTool('invoke_mcp_tool')
            return result(await this.call(gateway, {
                server: entry.upstream, tool: entry.name, arguments: args
            }, signal, entry.name))
        }
        throw new PublicError('Tool unavailable.')
    }

    async listTools(signal: AbortSignal) {
        const entries = await this.entries('tool')
        const tools: McpTool[] = []
        for (const entry of entries) {
            signal.throwIfAborted()
            if (entry.kind !== 'tool') continue
            try {
                tools.push({
                    name: directName(entry.id),
                    title: entry.name,
                    ...(await this.toolDescription(entry, signal))
                })
            } catch {
                signal.throwIfAborted()
                // One tool's unavailable factory/schema should not hide the entire list.
            }
        }
        return tools
    }

    async invokeNamedTool(name: string, args: Record<string, unknown>, signal: AbortSignal) {
        const entry = (await this.entries('tool')).find((entry) => directName(entry.id) === name)
        if (!entry) throw new PublicError('Tool unavailable.')
        return this.invoke(entry.id, args, signal)
    }

    private files(entry: Extract<Entry, { kind: 'skill' }>) {
        const prefix = entry.name + '/'
        return (this.client.skillFiles ?? [])
            .filter((value) => value.startsWith(prefix))
            .map((value) => value.slice(prefix.length))
            .filter((file) => /^(references|assets|scripts)\//.test(file) &&
                file.split('/').every((part) => /^[^.:\\][^:\\]*$/.test(part)))
            .map((name) => ({ name, uri: resourceUri(entry.name, name) }))
    }

    async resources() {
        const entries = await this.entries('skill')
        return entries.flatMap((entry) => entry.kind === 'skill' ? this.files(entry) : [])
    }

    async readResource(uri: string) {
        for (const entry of await this.entries('skill')) {
            if (entry.kind !== 'skill') continue
            const file = this.files(entry).find((item) => item.uri === uri)
            if (!file) continue
            const body = await readSkillFile(entry.dir, file.name)
            if (!body) break
            try {
                const text = new TextDecoder('utf-8', { fatal: true }).decode(body)
                if (!text.includes('\0')) return { uri, mimeType: 'text/plain', text }
            } catch {}
            return { uri, mimeType: 'application/octet-stream', blob: body.toString('base64') }
        }
        throw new PublicError('Skill file unavailable.')
    }
}

function input<T extends z.ZodTypeAny>(definition: T, args: Record<string, unknown>): z.output<T> {
    const parsed = definition.safeParse(args)
    if (!parsed.success) throw new PublicError('Invalid arguments for the ChatLuna MCP tool.')
    return parsed.data
}

export function addHandlers(server: Server, catalog: Catalog, timeout: number) {
    const signal = (request: AbortSignal) => AbortSignal.any([
        request, AbortSignal.timeout(timeout), ...(catalog.signal ? [catalog.signal] : [])
    ])
    server.setRequestHandler(ListToolsRequestSchema, async (_req, extra) => {
        return { tools: [...helpers, ...await catalog.listTools(signal(extra.signal))] }
    })
    server.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: await catalog.resources() }))
    server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({ resourceTemplates: [] }))
    server.setRequestHandler(ReadResourceRequestSchema, async (req) => {
        try { return { contents: [await catalog.readResource(req.params.uri)] } }
        catch { throw new PublicError('Skill file unavailable.') }
    })
    server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
        const args = req.params.arguments ?? {}
        const abort = signal(extra.signal)
        try {
            switch (req.params.name) {
                case 'chatluna_search': {
                    const query = input(search, args)
                    return await catalog.search(query.query, query.kind, query.limit, query.offset, abort)
                }
                case 'chatluna_describe':
                    return await catalog.describe(input(describe, args).id, abort)
                case 'chatluna_invoke': {
                    const call = input(invoke, args)
                    return await catalog.invoke(call.id, call.arguments, abort)
                }
                case 'chatluna_read_skill_file': {
                    try {
                        const resource = await catalog.readResource(input(readFile, args).uri)
                        return { content: [{ type: 'resource' as const, resource }] }
                    } catch {
                        throw new PublicError('Skill file unavailable.')
                    }
                }
                default:
                    return await catalog.invokeNamedTool(req.params.name, args, abort)
            }
        } catch (error) {
            const text = error instanceof PublicError ? error.message :
                abort.aborted ? 'ChatLuna tool call cancelled or timed out.' :
                'ChatLuna could not complete this request.'
            return { content: [{ type: 'text', text }], isError: true }
        }
    })
}

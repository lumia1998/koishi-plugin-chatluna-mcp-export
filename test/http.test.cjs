const assert = require('node:assert/strict')
const { once } = require('node:events')
const fs = require('node:fs/promises')
const { createServer } = require('node:net')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')
const { Client } = require('@modelcontextprotocol/sdk/client/index.js')
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js')
const { Tool, tool } = require('@langchain/core/tools')
const { App } = require('koishi')
const koishiServer = require('@koishijs/plugin-server').default
const { z } = require('zod/v3')
require('koishi-plugin-chatluna')
const { PlatformService } = require('koishi-plugin-chatluna/llm-core/platform/service')
const plugin = require('../lib')

async function freePort() {
    const server = createServer().listen(0, '127.0.0.1')
    await once(server, 'listening')
    const port = server.address().port
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
    return port
}

class WebSearch extends Tool {
    name = 'web_search'
    description = 'Search the web'
    async _call(input, _manager, config) {
        return [input, config.configurable.agentContext.source, config.configurable.agentContext.channelId ?? 'standalone'].join(':')
    }
}

test('Koishi plugin serves MCP SDK clients with per-client scope across all endpoints', async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chatluna-mcp-export-'))
    t.after(() => fs.rm(root, { recursive: true, force: true }))
    const skillRoot = path.join(root, 'data', 'chatluna', 'skills')
    const guideDir = path.join(skillRoot, 'guide')
    const disabledDir = path.join(skillRoot, 'disabled')
    const outsideDir = path.join(root, 'data', 'chatluna', 'skills-private', 'outside')
    const linkedDir = path.join(skillRoot, 'linked')
    await fs.mkdir(path.join(guideDir, 'references'), { recursive: true })
    await fs.mkdir(disabledDir)
    await fs.mkdir(outsideDir, { recursive: true })
    await fs.writeFile(path.join(guideDir, 'SKILL.md'), '# Approved guide')
    await fs.writeFile(path.join(disabledDir, 'SKILL.md'), '# Disabled guide')
    await fs.writeFile(path.join(outsideDir, 'SKILL.md'), '# Outside the skill directory')
    await fs.symlink(outsideDir, linkedDir, 'junction')
    await fs.writeFile(path.join(guideDir, 'references', 'approved.md'), 'reference body')
    await fs.writeFile(path.join(guideDir, 'references', 'private.md'), 'not authorized')

    const port = await freePort()
    const app = new App()
    app.baseDir = root
    const serverFork = app.plugin(koishiServer, { host: '127.0.0.1', port })
    app.server.get('/fixture', (http) => { http.body = 'Koishi route' })
    const platform = new PlatformService(app)
    const settings = []
    const enable = (implementation, policy = {}, authorization) => {
        const { name, description } = implementation
        platform.registerTool(name, { description, selector: () => true, createTool: () => implementation, authorization })
        settings.push({
            name, enabled: true, main: true, authority: 0,
            chatlunaEnabled: true, characterEnabled: true, ...policy
        })
    }
    enable(new WebSearch({}))
    enable(tool(async () => {
        throw new Error('A blocked function must not run')
    }, { name: 'restricted', schema: z.object({}) }), { authority: 3 })
    enable(tool(async () => 'character only', {
        name: 'group_documentation', description: 'docs', schema: z.object({})
    }), { chatlunaEnabled: false, characterGroupIds: ['allowed-group'] })
    enable(tool(async () => 'query result', {
        name: 'sessionless_query', description: 'An authorized standalone query', schema: z.object({})
    }), {}, () => true)
    enable(tool(async () => {
        throw new Error('A session-only tool must never run without its session')
    }, { name: 'session_only', schema: z.object({}) }), {}, (session) => !!session)
    enable(tool(async () => {
        throw new Error('A tool that cannot determine its authorization must never run')
    }, { name: 'strict_session', schema: z.object({}) }), {}, (session) => session.platform === 'fixture')
    const lateTool = tool(async () => ({
        result: { recordCount: 2 }
    }), { name: 'late_added', description: 'late capability', schema: z.object({}) })

    const llm = {
        currentConfig: { defaultModel: 'fixture/chat', defaultEmbeddings: 'fixture/vector' },
        createEmbeddings: async (name) => {
            assert.equal(name, 'fixture/vector')
            return { value: {} }
        },
        createChatModel: async (name) => {
            assert.equal(name, 'fixture/chat')
            return { value: {} }
        },
        platform
    }

    const gateways = new Map([
        ['search_mcp_tools', tool(async ({ server, tool: name }) => {
            if (name !== 'docs_search' || server === 'unused') throw new Error('unknown upstream')
            return JSON.stringify({ result: {
                server, name, summary: server + ' docs',
                inputSchema: {
                    '$schema': 'https://json-schema.org/draft/2020-12/schema',
                    type: 'object',
                    properties: { q: { type: 'string' } },
                    required: ['q'], additionalProperties: false
                }
            } })
        }, { name: 'search_mcp_tools', schema: z.object({ action: z.string(), server: z.string(), tool: z.string() }) })],
        ['invoke_mcp_tool', tool(async ({ server, arguments: args }, config) => {
            assert.deepEqual(config.configurable.toolMask.allow, ['docs_search'])
            return server + ':' + args.q
        }, { name: 'invoke_mcp_tool', schema: z.object({ server: z.string(), tool: z.string(), arguments: z.record(z.unknown()) }) })]
    ])
    for (const implementation of gateways.values()) enable(implementation)

    const guide = {
        id: 'guide-id', name: 'guide', description: 'Documentation guide', dir: guideDir,
        mode: 'description', state: 'ready', available: true, implicitInvocation: true,
        enabled: true, main: true, chatlunaEnabled: true, characterEnabled: false, authority: 0
    }
    app.set('chatluna', llm)
    app.set('chatluna_agent', {
        permission: {
            listTools: () => settings,
            isSessionAllowed: (session, source, item) => source === 'chatluna'
                ? item.chatlunaEnabled
                : item.characterEnabled && (!item.characterGroupIds || item.characterGroupIds.includes(session.guildId))
        },
        skills: {
            listSkills: () => [
                guide,
                { ...guide, id: 'disabled-id', name: 'disabled', dir: disabledDir, enabled: false },
                { ...guide, id: 'outside-id', name: 'outside', dir: outsideDir },
                { ...guide, id: 'linked-id', name: 'linked', dir: linkedDir }
            ]
        },
        mcp: {
            listTools: () => [{ name: 'docs_search', enabled: true }, { name: 'docs_search', enabled: true }],
            getStatus: () => ({
                servers: { vendor: {}, other: {}, unused: {} },
                tools: { docs_search: { server: 'other', name: 'docs_search', enabled: true } }
            })
        }
    })
    app.set('database', {
        getUser: async (platform, userId) => {
            if (platform === 'onebot') {
                if (userId === '22222') return { id: 42, authority: 5 }
                if (userId !== '55555') return
            }
            return { id: 42, authority: 1 }
        }
    })
    const sentMessages = []
    const bot = {
        platform: 'fixture', selfId: 'bot',
        sendMessage: async (...args) => { sentMessages.push(args); return [] },
        session: (event) => ({
            ...event, userId: event.user.id, channelId: event.channel.id,
            guildId: event.guild?.id, isDirect: event.channel.type === 1,
            send: (message) => bot.sendMessage(event.channel.id, message),
            observeUser: async function () { this.user = { id: 42, authority: 1 } }
        })
    }
    let onebotEvent
    app.bots.push(bot, {
        platform: 'onebot',
        selfId: '11111',
        session(event) {
            onebotEvent = event
            const session = bot.session(event)
            session.observeUser = async () => { session.user = await app.database.getUser('onebot', event.user.id) }
            return session
        }
    })
    const binding = {
        platform: 'fixture', selfId: 'bot', userId: 'user',
        channelId: 'channel', guildId: 'allowed-group', isDirect: false
    }
    const mainToken = 'a'.repeat(40)
    const characterToken = 'b'.repeat(40)
    const blockedToken = 'c'.repeat(40)
    const basicToken = 'd'.repeat(40)
    t.after(async () => {
        serverFork.dispose()
        await app.stop()
    })
    const exporter = app.plugin(plugin, {
        token: basicToken,
        host: '192.0.2.1',
        port: 3817,
        advanced: {
            clients: [
                { id: 'main', token: mainToken, mode: 'catalog', tools: ['*'], skillFiles: ['guide/references/approved.md'] },
                { id: 'character', token: characterToken, source: 'character', mode: 'direct', binding,
                    tools: ['tool:group_documentation', 'tool:web_search'], skills: [] },
                { id: 'blocked-group', token: blockedToken, source: 'character', tools: ['tool:group_documentation'], binding: { ...binding, guildId: 'other-group' } }
            ]
        }
    })
    await app.start()
    if (!app.server._http.listening) await once(app.server._http, 'listening')
    const endpoint = new URL('http://127.0.0.1:' + port + '/mcp')
    assert.equal(await (await fetch(new URL('/fixture', endpoint))).text(), 'Koishi route')
    assert.equal((await fetch(endpoint, { method: 'POST' })).status, 401)
    assert.equal((await fetch(endpoint, { headers: { origin: 'https://example.test' } })).status, 403)
    const oversized = await fetch(endpoint, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + mainToken, 'content-type': 'application/json' },
        body: JSON.stringify({ data: 'x'.repeat(1024 * 1024) })
    })
    assert.equal(oversized.status, 413)

    async function connect(token, url = endpoint) {
        const client = new Client({ name: 'test', version: '1' })
        const transport = new StreamableHTTPClientTransport(url, {
            requestInit: { headers: { authorization: 'Bearer ' + token } }
        })
        await client.connect(transport)
        t.after(() => client.close())
        return client
    }

    const main = await connect(mainToken)
    const basic = await connect(basicToken)
    const group = await connect(characterToken)
    const blocked = await connect(blockedToken)
    const call = (client, name, args) => client.callTool({ name: 'chatluna_' + name, arguments: args })
    const mainTools = (await main.listTools()).tools
    assert.deepEqual(mainTools.filter(({ title }) => !title).map(({ name }) => name), [
        'chatluna_search', 'chatluna_describe', 'chatluna_invoke', 'chatluna_read_skill_file'
    ])
    assert.deepEqual(mainTools.flatMap(({ title }) => title ? [title] : []).sort(), [
        'docs_search', 'docs_search', 'sessionless_query', 'web_search'
    ])
    const webSearch = mainTools.find(({ title }) => title === 'web_search')
    assert.equal((await main.callTool({ name: webSearch.name, arguments: { input: 'koishi' } })).content[0].text,
        'koishi:chatluna:standalone')
    assert.deepEqual((await basic.listTools()).tools.flatMap(({ title }) => title ? [title] : []), ['web_search'])
    const firstUse = (await call(basic, 'search', {})).structuredContent.results
    assert.deepEqual(firstUse.map(({ id }) => id), ['tool:web_search'])
    const page = (await call(main, 'search', { kind: 'tool', limit: 1 })).structuredContent
    const next = (await call(main, 'search', { kind: 'tool', limit: 1, offset: page.nextOffset })).structuredContent
    assert.notEqual(page.results[0].id, next.results[0].id)
    const available = (await call(main, 'search', { kind: 'tool', limit: 20 })).structuredContent.results.map(({ id }) => id)
    assert.deepEqual(available.sort(), [
        'mcp:other/docs_search', 'mcp:vendor/docs_search', 'tool:sessionless_query', 'tool:web_search'
    ])
    assert.equal((await call(main, 'invoke', { id: 'tool:sessionless_query' })).content[0].text, 'query result')
    assert.equal((await call(main, 'describe', { id: 'tool:session_only' })).isError, true)
    assert.equal((await call(main, 'describe', { id: 'tool:strict_session' })).isError, true)
    assert.equal((await call(main, 'describe', { id: 'tool:web_search' })).structuredContent.inputSchema.properties.input.type, 'string')
    const answer = await call(main, 'invoke', { id: 'tool:web_search', arguments: { input: 'koishi' } })
    assert.equal(answer.content[0].text, 'koishi:chatluna:standalone')
    assert.equal((await call(main, 'invoke', { id: 'tool:web_search', arguments: { input: 1 } })).isError, true)
    assert.equal((await call(main, 'describe', { id: 'tool:restricted' })).isError, true)
    assert.equal((await call(main, 'invoke', { id: 'tool:restricted' })).isError, true)
    assert.equal((await call(main, 'invoke', { id: 'mcp:vendor/docs_search', arguments: { q: 'one' } })).content[0].text, 'vendor:one')
    assert.equal((await call(main, 'describe', { id: 'mcp:unused/docs_search' })).isError, true)

    enable(lateTool)
    assert.ok((await call(main, 'search', { query: 'late' })).structuredContent.results.some(({ id }) => id === 'tool:late_added'))
    assert.ok((await main.listTools()).tools.some(({ title }) => title === 'late_added'))
    const skillResults = (await call(main, 'search', { kind: 'skill' })).structuredContent.results
    assert.deepEqual(skillResults.map(({ id }) => id), ['skill:guide'])
    for (const name of ['disabled', 'outside', 'linked']) {
        assert.equal((await call(main, 'describe', { id: 'skill:' + name })).isError, true)
    }
    const skill = (await call(main, 'describe', { id: 'skill:guide' })).structuredContent
    assert.equal(skill.markdown, '# Approved guide')
    assert.equal(skill.files.length, 1)
    assert.equal((await main.readResource({ uri: skill.files[0].uri })).contents[0].text, 'reference body')
    assert.equal((await call(main, 'read_skill_file', { uri: skill.files[0].uri })).content[0].resource.text, 'reference body')
    assert.equal((await call(main, 'read_skill_file', { uri: 'chatluna://skill/guide/references/private.md' })).isError, true)
    assert.equal((await call(group, 'describe', { id: 'skill:guide' })).isError, true)
    assert.equal((await call(basic, 'describe', { id: 'skill:guide' })).isError, true)
    await fs.writeFile(path.join(guideDir, 'SKILL.md'), '# Edited guide')
    assert.equal((await call(main, 'describe', { id: 'skill:guide' })).structuredContent.markdown, '# Edited guide')

    const groupTools = (await group.listTools()).tools
    const groupTool = groupTools.find(({ title }) => title === 'group_documentation')
    assert.ok(groupTool)
    assert.equal((await group.callTool({ name: groupTool.name })).content[0].text, 'character only')
    assert.equal((await blocked.listTools()).tools.some(({ name }) => name === groupTool.name), false)
    assert.equal((await blocked.callTool({ name: groupTool.name })).isError, true)
    const groupSearch = await call(group, 'invoke', { id: 'tool:web_search', arguments: { input: 'koishi' } })
    assert.equal(groupSearch.content[0].text, 'koishi:character:channel')
    assert.equal((await call(blocked, 'invoke', { id: 'tool:group_documentation' })).isError, true)
    assert.equal((await call(group, 'invoke', { id: 'tool:web_search', source: 'chatluna', arguments: { input: 'koishi' } })).isError, true)

    exporter.dispose()
    assert.equal((await fetch(endpoint, { method: 'POST' })).status, 404)
    assert.equal(await (await fetch(new URL('/fixture', endpoint))).text(), 'Koishi route')

    const legacy = app.plugin(plugin, {
        host: '192.0.2.1', port: 3817,
        path: '/existing-mcp', model: 'old-model', embeddings: 'old-embeddings',
        clients: [{ id: 'legacy', token: mainToken, tools: ['tool:web_search'] }]
    })
    const oldClient = await connect(mainToken, new URL('/existing-mcp', endpoint))
    const existing = await call(oldClient, 'invoke', { id: 'tool:web_search', arguments: { input: 'koishi' } })
    assert.equal(existing.content[0].text, 'koishi:chatluna:standalone')
    legacy.dispose()

    const qq = { bot: '11111', user: '22222' }
    const options = { token: basicToken, toolAccess: 'all' }
    const qqPrivate = app.plugin(plugin, { ...options, qq })
    const privateClient = await connect(basicToken)
    const privateAnswer = await call(privateClient, 'invoke', { id: 'tool:web_search', arguments: { input: 'koishi' } })
    assert.equal(privateAnswer.content[0].text, 'koishi:chatluna:private:22222')
    assert.equal(onebotEvent.channel.type, 1)
    assert.equal(onebotEvent.guild, undefined)
    assert.equal((await call(privateClient, 'describe', { id: 'tool:restricted' })).isError, undefined)
    qqPrivate.dispose()

    const qqGroup = app.plugin(plugin, { ...options, qq: { ...qq, group: '33333' } })
    const groupClient = await connect(basicToken)
    const groupAnswer = await call(groupClient, 'invoke', { id: 'tool:web_search', arguments: { input: 'koishi' } })
    assert.equal(groupAnswer.content[0].text, 'koishi:chatluna:33333')
    assert.equal(onebotEvent.channel.type, 0)
    assert.equal(onebotEvent.guild.id, '33333')
    qqGroup.dispose()

    const qqUnknown = app.plugin(plugin, { ...options, qq: { ...qq, user: '44444' } })
    const unknownClient = await connect(basicToken)
    assert.equal((await call(unknownClient, 'search', {})).isError, true)
    qqUnknown.dispose()

    enable(tool(async (_input, config) => {
        const { session, agentContext } = config.configurable
        assert.equal(session.user.authority, 5)
        assert.equal(session.isDirect, false)
        assert.equal(agentContext.userId, '22222')
        assert.equal(agentContext.channelId, '33333')
        assert.equal(agentContext.guildId, '33333')
        assert.equal(agentContext.conversationId, 'existing-conversation')
        return 'MCP reply'
    }, { name: 'group_query', schema: z.object({}) }), { authority: 5 }, (session) => session?.guildId === '33333')

    const groupBinding = {
        platform: 'onebot', selfId: '11111', userId: '22222', channelId: '33333',
        guildId: '33333', isDirect: false, conversationId: 'existing-conversation'
    }
    const silent = app.plugin(plugin, { advanced: { clients: [
        { id: 'admin', token: basicToken, tools: ['*'], binding: groupBinding },
        { id: 'user', token: mainToken, tools: ['*'], binding: { ...groupBinding, userId: '55555' } },
        { id: 'private', token: characterToken, tools: ['*'],
            binding: { ...groupBinding, channelId: 'private:22222', guildId: undefined, isDirect: true } }
    ] } })
    const admin = await connect(basicToken)
    const user = await connect(mainToken)
    const privateAgent = await connect(characterToken)
    assert.equal((await call(admin, 'invoke', { id: 'tool:group_query' })).content[0].text, 'MCP reply')
    assert.equal((await call(user, 'invoke', { id: 'tool:group_query' })).isError, true)
    assert.equal((await call(privateAgent, 'invoke', { id: 'tool:group_query' })).isError, true)
    assert.deepEqual(sentMessages, [])
    silent.dispose()

    app.plugin(plugin, {})
    assert.equal((await fetch(endpoint, {
        method: 'POST', headers: { authorization: 'Bearer ' + mainToken }
    })).status, 401)
})

test('the configuration keeps maintenance options out of the default form', () => {
    const { dict } = plugin.Config
    assert.deepEqual(Object.keys(dict).filter((key) => !dict[key].meta.hidden), ['advanced'])
    assert.deepEqual(Object.entries(dict.advanced.dict)
        .filter(([, option]) => !option.meta.hidden).map(([key]) => key), ['clients'])
    const token = dict.advanced.dict.clients.inner.dict.token
    assert.equal(token.meta.role, 'secret')
    assert.match(token.meta.description, /\[生成随机字符串\]\(https:\/\/www\.jyshare\.com\/front-end\/9111\/\)/)
    assert.equal(dict.advanced.dict.clients.inner.dict.mode.meta.hidden, true)
    assert.equal(dict.advanced.dict.clients.inner.dict.allowDelegation.meta.hidden, true)
    assert.equal(plugin.Config({}).toolAccess, 'search')
    const settings = plugin.Config({
        advanced: {
            path: '/custom-mcp',
            tools: ['tool:web_search'],
            skills: ['guide'],
            skillFiles: ['guide/references/approved.md'],
            clients: [{ id: 'saved-client', token: 'k'.repeat(40), source: 'character',
                binding: { platform: 'onebot', selfId: '11111', userId: '22222', channelId: '33333',
                    guildId: '33333', isDirect: false }, tools: ['tool:web_search'] }]
        }
    })
    assert.equal(settings.advanced.path, '/custom-mcp')
    assert.deepEqual(settings.advanced.tools, ['tool:web_search'])
    assert.deepEqual(settings.advanced.skills, ['guide'])
    assert.deepEqual(settings.advanced.skillFiles, ['guide/references/approved.md'])
    assert.equal(settings.advanced.clients[0].binding.guildId, '33333')
    assert.deepEqual(settings.advanced.clients[0].skills, ['*'])
})

import type { Context, Session, User } from 'koishi'

export interface Binding {
    platform: string
    selfId: string
    userId: string
    channelId: string
    guildId?: string
    isDirect: boolean
    conversationId?: string
    preset?: string
}

export interface ClientConfig {
    id: string
    token: string
    mode?: 'catalog' | 'direct'
    source?: 'chatluna' | 'character'
    tools?: string[]
    skills?: string[]
    skillFiles?: string[]
    binding?: Binding | null
    allowDelegation?: boolean
}

export interface Config {
    token?: string
    toolAccess?: 'search' | 'all'
    qq?: { bot?: string; user?: string; group?: string }
    advanced?: {
        path?: string
        timeoutMs?: number
        tools?: string[]
        skills?: string[]
        skillFiles?: string[]
        clients?: ClientConfig[]
    }
    path?: string
    timeoutMs?: number
    clients?: ClientConfig[]
}

export type UserSession = Session<User.Field>

export interface Availability {
    enabled: boolean
    main: boolean
    chatlunaEnabled: boolean
    characterEnabled: boolean
    authority: number
    characterGroupEnabled?: boolean
    characterPrivateEnabled?: boolean
    characterGroupMode?: 'all' | 'allow' | 'deny'
    characterPrivateMode?: 'all' | 'allow' | 'deny'
    characterGroupIds?: string[]
    characterPrivateIds?: string[]
}

export interface Skill extends Availability {
    id: string
    name: string
    description: string
    dir: string
    state: string
    mode: string
    available: boolean
    implicitInvocation: boolean
    remote?: boolean
    shadowedBy?: string
}

export interface Metadata {
    isMcp?: boolean
    serverName?: string
    group?: string
    tags?: string[]
    defaultAvailability?: {
        enabled?: boolean
        main?: boolean
        chatluna?: boolean
        characterScope?: 'all' | 'group' | 'private' | 'none'
    }
}

export interface RegisteredTool {
    name: string
    description?: string
    meta?: Metadata
}

export interface Tool {
    name: string
    description?: string
    schema: unknown
    invoke(input: unknown, config: Record<string, unknown>): Promise<unknown>
}

export interface Runtime {
    chatluna: {
        currentConfig?: { defaultModel?: string; defaultEmbeddings?: string }
        platform: {
            getToolRegistry(): Record<string, RegisteredTool>
            getTool(name: string): {
                authorization?: (session: UserSession | undefined) => boolean
                createTool(params: { embeddings: unknown }): Tool
            }
        }
        createChatModel(name: string): Promise<{ value: unknown }>
        createEmbeddings(name: string): Promise<{ value: unknown }>
    }
    chatluna_agent?: {
        args?: { config?: { tool?: { items?: Record<string, {
            enabled?: boolean
            main?: boolean
            authority?: number
            chatluna?: boolean
            character?: boolean
            characterGroup?: boolean
            characterPrivate?: boolean
            characterGroupMode?: 'all' | 'allow' | 'deny'
            characterPrivateMode?: 'all' | 'allow' | 'deny'
            characterGroupIds?: string[]
            characterPrivateIds?: string[]
        }> } } }
        permission: {
            listTools(): (Availability & { name: string })[]
            isSessionAllowed(session: UserSession | undefined, source: string, item: Availability): boolean
        }
        skills: {
            listSkills(): Skill[]
            getSkillContent(id: string): Promise<{ content: string } | undefined>
        }
        mcp: {
            listTools(): { name: string; enabled: boolean }[]
            getStatus(): {
                servers: Record<string, unknown>
                tools: Record<string, {
                    name: string
                    server: string
                    enabled: boolean
                    description?: string
                }>
            }
        }
    }
}

export type ExportContext = Context & Runtime

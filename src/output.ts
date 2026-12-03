import { ContentBlockSchema, type CallToolResult, type ContentBlock } from '@modelcontextprotocol/sdk/types.js'

export class PublicError extends Error {}

export function data(value: Record<string, unknown>): CallToolResult {
    return {
        content: [{ type: 'text', text: JSON.stringify(value) }],
        structuredContent: value
    }
}

function content(block: unknown): ContentBlock {
    if (typeof block === 'string') return { type: 'text', text: block }
    const parsed = ContentBlockSchema.safeParse(block)
    if (parsed.success) return parsed.data
    if (block && typeof block === 'object') {
        if ('type' in block && block.type === 'image_url' && 'image_url' in block) {
            const image = block.image_url
            const url = typeof image === 'string' ? image :
                image && typeof image === 'object' && 'url' in image ? image.url : undefined
            if (typeof url === 'string') {
                const inline = /^data:(image\/[\w.+-]+);base64,(.+)$/s.exec(url)
                if (inline) return { type: 'image', mimeType: inline[1], data: inline[2] }
            }
        }
        if ('type' in block && block.type === 'text' && 'text' in block && typeof block.text === 'string') {
            return { type: 'text', text: block.text }
        }
    }
    return { type: 'text', text: '[Unsupported content block]' }
}

export function result(value: unknown): CallToolResult {
    if (value && typeof value === 'object' && 'content' in value &&
        ('tool_call_id' in value || 'status' in value)) {
        if ('status' in value && value.status === 'error') {
            return { content: [{ type: 'text', text: 'ChatLuna tool reported an error.' }], isError: true }
        }
        value = value.content
    }
    if (Array.isArray(value) && value.every((block) => typeof block === 'string' ||
        (block && typeof block === 'object' && 'type' in block))) {
        return { content: value.map(content) }
    }
    if (typeof value === 'string') return { content: [content(value)] }
    if (value && typeof value === 'object') {
        return data({ result: JSON.parse(JSON.stringify(value)) })
    }
    return data({ result: value ?? null })
}

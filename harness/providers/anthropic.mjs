/**
 * Anthropic Messages API provider. Canonical blocks already use the
 * Anthropic shape, so translation is mostly about regrouping tool results.
 */

/**
 * Convert canonical messages to Anthropic wire messages.
 * Consecutive tool results merge into a single user message of tool_result blocks.
 * @param {Array} messages Canonical history.
 * @returns {Array} Wire messages.
 */
export function toAnthropicMessages(messages) {
    const wire = [];
    for (const message of messages) {
        if (message.role !== 'tool') {
            wire.push(message.role === 'assistant'
                ? {role: 'assistant', content: message.content}
                : {role: 'user', content: message.content});
            continue;
        }
        const block = {
            type: 'tool_result',
            tool_use_id: message.toolUseId,
            content: message.text,
            is_error: message.isError,
        };
        const last = wire[wire.length - 1];
        if (last?.role === 'user' && Array.isArray(last.content) && last.content[0]?.type === 'tool_result') {
            last.content.push(block);
        }
        else {
            wire.push({role: 'user', content: [block]});
        }
    }
    return wire;
}

/**
 * Convert an Anthropic response body to a canonical assistant message.
 * @param {Object} json Parsed response body.
 * @returns {Object} Canonical assistant message.
 */
export function fromAnthropicResponse(json) {
    const content = json.content
        .filter(block => block.type === 'text' || block.type === 'tool_use')
        .map(block => block.type === 'text'
            ? {type: 'text', text: block.text}
            : {type: 'tool_use', id: block.id, name: block.name, input: block.input ?? {}});
    return {role: 'assistant', content, stopReason: json.stop_reason ?? 'end_turn'};
}

/**
 * Create a provider for the Anthropic Messages API.
 * @param {Object} options Provider configuration.
 * @param {string} options.apiKey Sent as the x-api-key header, never logged.
 * @param {string} options.model Model identifier.
 * @param {string} [options.baseUrl] API root, without a trailing slash.
 * @param {number} [options.maxTokens] Completion budget, required by the API.
 * @param {Function} [options.fetchImpl] Fetch implementation for tests.
 * @returns {Object} Provider with a complete method.
 */
export function createAnthropicProvider({apiKey, model, baseUrl = 'https://api.anthropic.com', maxTokens = 8192, fetchImpl = fetch}) {
    return {
        name: 'anthropic',

        /**
         * Request one assistant turn.
         * @param {Object} request Canonical completion request.
         * @returns {Promise<Object>} Canonical assistant message.
         */
        async complete({system, messages, tools, signal}) {
            const body = {
                model,
                max_tokens: maxTokens,
                system,
                messages: toAnthropicMessages(messages),
            };
            if (tools?.length) {
                body.tools = tools.map(tool => ({name: tool.name, description: tool.description, input_schema: tool.inputSchema}));
            }
            const response = await fetchImpl(`${baseUrl}/v1/messages`, {
                method: 'POST',
                headers: {
                    'content-type': 'application/json',
                    'x-api-key': apiKey,
                    'anthropic-version': '2023-06-01',
                },
                body: JSON.stringify(body),
                signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)].filter(Boolean)),
            });
            if (!response.ok) {
                const detail = (await response.text()).slice(0, 300);
                throw new Error(`Anthropic API ${response.status}: ${detail}`);
            }
            return fromAnthropicResponse(await response.json());
        },
    };
}

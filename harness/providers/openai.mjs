/**
 * OpenAI-compatible chat completions provider. Covers OpenAI itself and
 * compatible services (DeepSeek, Doubao, Qwen, Kimi) selected by baseUrl.
 */

const finishReasons = {stop: 'end_turn', tool_calls: 'tool_use', length: 'max_tokens'};

/**
 * Convert canonical messages to OpenAI wire messages, system prompt first.
 * @param {string} system System prompt, omitted when empty.
 * @param {Array} messages Canonical history.
 * @returns {Array} Wire messages.
 */
export function toOpenAIMessages(system, messages) {
    const wire = system ? [{role: 'system', content: system}] : [];
    for (const message of messages) {
        if (message.role === 'user') {
            wire.push({role: 'user', content: message.content});
        }
        else if (message.role === 'assistant') {
            const text = message.content.filter(block => block.type === 'text').map(block => block.text).join('\n');
            const uses = message.content.filter(block => block.type === 'tool_use');
            const entry = {role: 'assistant', content: text || null};
            if (uses.length) {
                entry.tool_calls = uses.map(use => ({
                    id: use.id,
                    type: 'function',
                    function: {name: use.name, arguments: JSON.stringify(use.input ?? {})},
                }));
            }
            wire.push(entry);
        }
        else if (message.role === 'tool') {
            wire.push({role: 'tool', tool_call_id: message.toolUseId, content: message.text});
        }
    }
    return wire;
}

/**
 * Convert an OpenAI response body to a canonical assistant message.
 * @param {Object} json Parsed response body.
 * @returns {Object} Canonical assistant message.
 * @throws {Error} Tool arguments that are not valid JSON.
 */
export function fromOpenAIResponse(json) {
    const choice = json.choices?.[0];
    const message = choice?.message ?? {};
    const content = [];
    if (message.content) {
        content.push({type: 'text', text: message.content});
    }
    for (const call of message.tool_calls ?? []) {
        let input;
        try {
            input = JSON.parse(call.function.arguments);
        }
        catch {
            throw new Error(`Model returned malformed tool arguments for ${call.function.name}.`);
        }
        content.push({type: 'tool_use', id: call.id, name: call.function.name, input});
    }
    return {role: 'assistant', content, stopReason: finishReasons[choice?.finish_reason] ?? choice?.finish_reason ?? 'end_turn'};
}

/**
 * Create a provider for OpenAI-compatible chat completions endpoints.
 * @param {Object} options Provider configuration.
 * @param {string} options.apiKey Sent as a bearer token, never logged.
 * @param {string} options.model Model identifier.
 * @param {string} [options.baseUrl] API root including the version path, without a trailing slash.
 * @param {number} [options.maxTokens] Completion budget.
 * @param {Function} [options.fetchImpl] Fetch implementation for tests.
 * @returns {Object} Provider with a complete method.
 */
export function createOpenAIProvider({apiKey, model, baseUrl = 'https://api.openai.com/v1', maxTokens = 8192, fetchImpl = fetch}) {
    return {
        name: 'openai',

        /**
         * Request one assistant turn.
         * @param {Object} request Canonical completion request.
         * @returns {Promise<Object>} Canonical assistant message.
         */
        async complete({system, messages, tools, signal}) {
            const body = {
                model,
                max_tokens: maxTokens,
                messages: toOpenAIMessages(system, messages),
            };
            if (tools?.length) {
                body.tools = tools.map(tool => ({
                    type: 'function',
                    function: {name: tool.name, description: tool.description, parameters: tool.inputSchema},
                }));
            }
            const response = await fetchImpl(`${baseUrl}/chat/completions`, {
                method: 'POST',
                headers: {
                    'content-type': 'application/json',
                    authorization: `Bearer ${apiKey}`,
                },
                body: JSON.stringify(body),
                signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)].filter(Boolean)),
            });
            if (!response.ok) {
                const detail = (await response.text()).slice(0, 300);
                throw new Error(`OpenAI-compatible API ${response.status}: ${detail}`);
            }
            return fromOpenAIResponse(await response.json());
        },
    };
}

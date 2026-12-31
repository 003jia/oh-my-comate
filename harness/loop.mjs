/**
 * Provider-agnostic agent loop over canonical messages.
 *
 * Canonical blocks: {type: 'text', text} and {type: 'tool_use', id, name, input}.
 * Canonical messages: user (string content), assistant (block array), and
 * tool results as {role: 'tool', toolUseId, name, text, isError}.
 */

/**
 * Drive model/tool rounds until the model replies without tool use.
 * @param {Object} options Loop configuration.
 * @param {Object} options.provider Provider with complete({system, messages, tools, signal}).
 * @param {string} options.system System prompt passed to every request.
 * @param {Array} options.messages Canonical history, mutated in place; starts with the user input.
 * @param {Array} options.tools Canonical tool schemas offered to the model.
 * @param {Function} options.execute async (use, signal) => {text, isError}; errors are fed back as results.
 * @param {number} [options.maxRounds] Round cap guarding runaway tool use.
 * @param {AbortSignal} [options.signal] Cancellation; abort errors propagate.
 * @param {Function} [options.onEvent] Receives {type: 'assistant'|'tool_result', message}.
 * @returns {Promise<Object>} {messages, stopReason, rounds}.
 */
export async function runAgentLoop({provider, system, messages, tools, execute, maxRounds = 32, signal, onEvent}) {
    let rounds = 0;
    while (rounds < maxRounds) {
        signal?.throwIfAborted();
        const reply = await provider.complete({system, messages, tools, signal});
        messages.push(reply);
        onEvent?.({type: 'assistant', message: reply});
        rounds++;
        const uses = reply.content.filter(block => block.type === 'tool_use');
        if (!uses.length) {
            return {messages, stopReason: reply.stopReason ?? 'end_turn', rounds};
        }
        for (const use of uses) {
            let result;
            if (signal?.aborted) {
                result = {text: 'Cancelled by user', isError: true};
            }
            else {
                try {
                    result = await execute(use, signal);
                }
                catch (error) {
                    result = {text: error?.message ?? String(error), isError: true};
                }
            }
            const message = {role: 'tool', toolUseId: use.id, name: use.name, text: result.text, isError: !!result.isError};
            messages.push(message);
            onEvent?.({type: 'tool_result', message});
        }
        // After an abort every tool_use in this reply still has a matching
        // tool result (the unexecuted ones are marked cancelled), so the
        // history stays valid for the next user turn before abort propagates.
        signal?.throwIfAborted();
    }
    return {messages, stopReason: 'max_rounds', rounds};
}

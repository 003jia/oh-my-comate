/**
 * Bridge between the agent loop and the existing file/command suites.
 * Validates arguments, gates non-read-only tools behind approval and
 * converts every failure into an error result the model can react to.
 */
import {createFileSuite, tools as fileTools} from '../tools/files/suite.mjs';
import {createCommandSuite, tools as commandTools} from '../tools/bash/suite.mjs';
import {createWebSuite, tools as webTools} from '../tools/web/suite.mjs';
import {validate} from '../tools/validate.mjs';

const tools = [...fileTools, ...commandTools, ...webTools];

/**
 * Create a tool executor for one workspace.
 * @param {Object} options Executor configuration.
 * @param {string} options.root Absolute workspace root for the underlying suites.
 * @param {Function} options.approve async (use, signal) => boolean|string for non-read-only tools.
 *   true allows the call, false denies it, and a non-empty string denies it with that reason.
 * @param {Object} [options.web] Test seams passed to createWebSuite (endpoint, fetchImpl).
 * @returns {Object} {tools, execute, close}; execute never rejects.
 */
export function createToolExecutor({root, approve, web}) {
    const fileCall = createFileSuite(root);
    const shell = createCommandSuite(root);
    const search = createWebSuite(web);
    return {
        tools,

        /**
         * Validate, approve and run one canonical tool_use block.
         * @param {Object} use Tool call with name and input.
         * @param {AbortSignal} signal Cancellation for command execution.
         * @returns {Promise<Object>} {text, isError}; never rejects.
         */
        async execute(use, signal) {
            try {
                if (signal?.aborted) {
                    throw new Error('Cancelled by user');
                }
                const tool = tools.find(entry => entry.name === use.name);
                if (!tool) {
                    throw new Error(`Unknown tool: ${use.name}`);
                }
                validate(tool.inputSchema, use.input);
                if (tool.annotations?.readOnlyHint !== true) {
                    const decision = await approve(use, signal);
                    // Re-check after the async approval prompt: approval that
                    // arrives after cancellation must not cause side effects.
                    if (signal?.aborted) {
                        throw new Error('Cancelled by user');
                    }
                    if (decision !== true) {
                        const reason = typeof decision === 'string' && decision.trim()
                            ? decision.trim()
                            : 'User denied this operation.';
                        throw new Error(reason);
                    }
                }
                if (signal?.aborted) {
                    throw new Error('Cancelled by user');
                }
                if (fileTools.includes(tool)) {
                    return {text: fileCall(tool.name, use.input), isError: false};
                }
                if (webTools.includes(tool)) {
                    return await search(tool.name, use.input, signal ?? new AbortController().signal);
                }
                // The command suite dereferences the signal; fall back to one that never fires.
                return await shell.call(tool.name, use.input, signal ?? new AbortController().signal);
            }
            catch (error) {
                if (signal?.aborted) {
                    return {text: 'Cancelled by user', isError: true};
                }
                return {text: error?.message ?? String(error), isError: true};
            }
        },

        /** Stop any running background commands. */
        close() {
            shell.close();
        },
    };
}

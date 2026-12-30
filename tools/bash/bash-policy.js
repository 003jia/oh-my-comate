/** @file Model-facing guards and timeout/wait helpers for the Bash tool. */
import {open} from 'node:fs/promises';

/** @const {number} Default wait for a background task before wait_task returns its status. */
export const DEFAULT_WAIT_TIMEOUT_MS = 30_000;

/** @const {number} Upper bound for one wait_task call so a wait cannot block forever. */
export const MAX_WAIT_TIMEOUT_MS = 600_000;

/** @const {number} Maximum UTF-8 tail returned with wait_task output. */
export const WAIT_OUTPUT_TAIL_BYTES = 4096;

/**
 * Detect a command that begins with a fixed sleep.
 * Fixed sleeps cannot exit early when the following work is already ready, so the
 * runtime rejects them and points the model at bounded readiness checks or WaitTask.
 * @param {string} command Shell command text.
 * @return {{duration: string}|undefined} Matched duration, if any.
 */
export function findLeadingSleep(command) {
    if (typeof command !== 'string') {
        return undefined;
    }
    const match = /^\s*sleep\s+([0-9]+(?:\.[0-9]+)?[smhd]?)\s*(?:$|[;&|\n])/.exec(command);
    return match ? {duration: match[1]} : undefined;
}

/**
 * Explain why a leading fixed sleep is rejected and what to use instead.
 * @param {{duration: string}} sleep Matched leading sleep.
 * @return {string} Model-facing rejection text.
 */
export function sleepGuardMessage(sleep) {
    return [
        `Command rejected: a leading fixed sleep (sleep ${sleep.duration}) always blocks for the full duration even when the next command is ready sooner.`,
        'Do not start a command with sleep.',
        'For a background command, use run_in_background and wait with WaitTask (or end your reply and wait for the completion notification).',
        'For a service or resource, use a bounded readiness loop that exits as soon as the check succeeds, for example: for i in $(seq 1 30); do <check> && break; sleep 1; done',
    ].join('\n');
}

/**
 * Parse an optional positive integer duration in milliseconds.
 * @param {unknown} value Raw parameter value.
 * @param {string} name Parameter name for the error message.
 * @return {number|undefined} Validated duration.
 */
export function parsePositiveIntegerMs(value, name) {
    if (value === undefined || value === null) {
        return undefined;
    }
    const number = typeof value === 'string' && value.trim() ? Number(value) : value;
    if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < 1) {
        throw new Error(`Parameter '${name}' must be a positive integer number of milliseconds.`);
    }
    return number;
}

/**
 * Validate the optional Bash timeout_ms parameter.
 * @param {unknown} value Raw timeout_ms value.
 * @return {number|undefined} Positive timeout or undefined when omitted.
 */
export function parseCommandTimeoutMs(value) {
    return parsePositiveIntegerMs(value, 'timeout_ms');
}

/**
 * Validate wait_task parameters.
 * @param {unknown} params Tool arguments.
 * @return {{taskId: string, timeoutMs: number}} Normalized arguments.
 */
export function parseWaitTaskArguments(params) {
    const input = params && typeof params === 'object' && !Array.isArray(params) ? params : {};
    if (typeof input.task_id !== 'string' || !input.task_id) {
        throw new Error("Parameter 'task_id' is required and must be a non-empty string.");
    }
    const timeoutMs = parsePositiveIntegerMs(input.timeout_ms, 'timeout_ms') ?? DEFAULT_WAIT_TIMEOUT_MS;
    if (timeoutMs > MAX_WAIT_TIMEOUT_MS) {
        throw new Error(`Parameter 'timeout_ms' must be at most ${MAX_WAIT_TIMEOUT_MS} milliseconds.`);
    }
    return {taskId: input.task_id, timeoutMs};
}

/**
 * Format a wait_task outcome from task state and output facts.
 * @param {Object} result Task facts.
 * @return {{text: string, details: Object}} Tool text and metadata.
 */
export function formatWaitTaskResult(result) {
    const {taskId, description, state, exitCode, timedOut, timeoutMs, stillRunning, waitTimeoutMs, waitedMs, outputPath, tail} = result;
    const lines = [];
    if (stillRunning) {
        lines.push(`Task ${taskId} is still running after ${waitedMs}ms (wait limit ${waitTimeoutMs}ms).`);
    }
    else if (state === 'completed') {
        lines.push(`Task ${taskId} completed${typeof exitCode === 'number' ? ` with exit code ${exitCode}` : ''}.`);
    }
    else if (state === 'cancelled') {
        lines.push(`Task ${taskId} was cancelled.`);
    }
    else if (timedOut) {
        lines.push(`Task ${taskId} failed (timed out after ${timeoutMs}ms).`);
    }
    else {
        lines.push(`Task ${taskId} failed${typeof exitCode === 'number' ? ` with exit code ${exitCode}` : ''}.`);
    }
    if (description) {
        lines.push(`Description: ${description}`);
    }
    if (outputPath) {
        lines.push(`Output file: ${outputPath}`);
    }
    if (tail) {
        lines.push(`Output tail:\n${tail}`);
    }
    return {
        text: lines.join('\n'),
        details: {
            taskId,
            state,
            ...(typeof exitCode === 'number' ? {exitCode} : {}),
            ...(stillRunning ? {stillRunning: true} : {}),
            ...(timedOut ? {timedOut: true} : {}),
            ...(timeoutMs !== undefined ? {timeoutMs} : {}),
            ...(outputPath ? {outputPath} : {}),
            waitedMs,
        },
    };
}

/**
 * Read a bounded tail of a command output artifact.
 * Artifact files start with a status header; small files strip that header, while
 * large files keep only their last bytes and start after a partial line.
 * @param {string} path Output artifact path.
 * @param {number} maxBytes Maximum UTF-8 bytes returned.
 * @return {Promise<string>} Tail text, or empty when unreadable.
 */
export async function readOutputTail(path, maxBytes = WAIT_OUTPUT_TAIL_BYTES) {
    if (!path) {
        return '';
    }
    let file;
    try {
        file = await open(path, 'r');
        const {size} = await file.stat();
        if (!size) {
            return '';
        }
        const length = Math.min(size, maxBytes);
        const offset = size - length;
        const buffer = Buffer.alloc(length);
        const {bytesRead} = await file.read(buffer, 0, length, offset);
        let text = buffer.subarray(0, bytesRead).toString('utf8').replace(/^\uFFFD+/, '');
        if (offset > 0) {
            const newline = text.indexOf('\n');
            text = '...\n' + (newline >= 0 ? text.slice(newline + 1) : text);
        }
        else if (text.startsWith('status: ')) {
            const headerEnd = text.indexOf('\n---\n');
            if (headerEnd >= 0) {
                text = text.slice(headerEnd + 5);
            }
        }
        return text.replace(/\s+$/, '');
    }
    catch {
        return '';
    }
    finally {
        await file?.close().catch(() => {});
    }
}

/**
 * Terminal rendering layer for the harness CLI.
 *
 * Colors, the compact header, the user/assistant transcript styling and the
 * waiting spinner are enabled only when stdout is a TTY and NO_COLOR is unset.
 * Non-TTY runs keep the plain output the CLI printed before this layer existed.
 * Transient status always goes to stderr so piped stdout contains only answers.
 */

const RESET = '\x1b[0m';
const ANSI_ESCAPE_RE = /\x1b\[[0-9;]*[A-Za-z]/g;
const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const SPINNER_INTERVAL_MS = 100;

/**
 * Estimate terminal display column width for a single line of text.
 * Strips ANSI escapes and treats East Asian wide characters and emoji as 2 columns.
 * @param {string} text Single-line string to measure.
 * @returns {number} Estimated display width in terminal columns.
 */
export function displayWidth(text) {
    const clean = String(text).replace(ANSI_ESCAPE_RE, '');
    let width = 0;
    for (const char of clean) {
        const code = char.codePointAt(0);
        if (code === undefined) {
            continue;
        }
        // Combining marks take zero width.
        if (
            (code >= 0x0300 && code <= 0x036f)
            || (code >= 0x1ab0 && code <= 0x1aff)
            || (code >= 0x1dc0 && code <= 0x1dff)
            || (code >= 0x20d0 && code <= 0x20ff)
            || (code >= 0xfe20 && code <= 0xfe2f)
        ) {
            continue;
        }
        // Common CJK, full-width punctuation and emoji ranges take 2 columns.
        if (
            code >= 0x1100 && (
                code <= 0x115f
                || code === 0x2329
                || code === 0x232a
                || (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f)
                || (code >= 0xac00 && code <= 0xd7a3)
                || (code >= 0xf900 && code <= 0xfaff)
                || (code >= 0xfe10 && code <= 0xfe19)
                || (code >= 0xfe30 && code <= 0xfe6f)
                || (code >= 0xff00 && code <= 0xff60)
                || (code >= 0xffe0 && code <= 0xffe6)
                || (code >= 0x1f300 && code <= 0x1faff)
                || (code >= 0x20000 && code <= 0x3fffd)
            )
        ) {
            width += 2;
        }
        else {
            width += 1;
        }
    }
    return width;
}

/** Compact one-line preview of a string value for approval prompts. */
function preview(value, max = 120) {
    if (value === undefined) {
        return '(missing)';
    }
    const text = JSON.stringify(String(value));
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * Build the tool-specific approval details shown before asking the user.
 * @param {Object} use Canonical tool_use block.
 * @param {string} root Workspace root used to resolve relative working directories.
 * @returns {{lines: string[], warning: string|null}} Approval copy.
 */
export function formatApproval(use, root) {
    const input = use.input ?? {};
    if (use.name === 'EditSafe') {
        return {
            lines: [
                `file_path: ${input.file_path ?? '(missing)'}`,
                input.replace_all === true ? 'replace_all: yes (all occurrences)' : 'replace_all: no',
                `old_string → new_string: ${preview(input.old_string)} → ${preview(input.new_string)}`,
            ],
            warning: null,
        };
    }
    if (use.name === 'BashEnhanced') {
        const background = input.run_in_background === true;
        const timeout = input.timeout_ms === undefined ? 'default 600000 ms' : `${input.timeout_ms} ms`;
        return {
            lines: [
                `command: $ ${String(input.command ?? '(missing)')}`,
                `working_directory: ${input.working_directory ?? '.'} (resolved from ${root})`,
                `background: ${background ? 'yes [run_in_background]' : 'no'}`,
                `timeout: ${timeout}`,
            ],
            warning: 'WARNING: BashEnhanced runs with your user privileges and is NOT sandboxed.',
        };
    }
    if (use.name === 'StopTask') {
        return {
            lines: [`task_id: ${input.task_id ?? '(missing)'}`],
            warning: 'WARNING: this stops the background task if it is still running.',
        };
    }
    return {
        lines: [`input: ${preview(JSON.stringify(input))}`],
        warning: 'WARNING: this tool can modify the workspace.',
    };
}

/**
 * One-line summary of a tool invocation for the transcript.
 * @param {Object} use Canonical tool_use block.
 * @param {string} root Workspace root used when working_directory is omitted.
 * @returns {string} Summary text without the leading arrow.
 */
export function formatToolCall(use, root) {
    if (use.name === 'BashEnhanced') {
        return `$ ${use.input.command}  (in ${use.input.working_directory ?? root})`;
    }
    if (use.name === 'EditSafe') {
        return `edit ${use.input.file_path}${use.input.replace_all === true ? ' (replace_all)' : ''}`;
    }
    if (use.name === 'StopTask' || use.name === 'WaitTask') {
        return `${use.name} ${use.input.task_id}`;
    }
    return `${use.name} ${JSON.stringify(use.input).slice(0, 120)}`;
}

/**
 * Create the terminal renderer bound to a pair of streams.
 * @param {Object} [options] Renderer options.
 * @param {NodeJS.WritableStream} [options.stdout] Standard output stream.
 * @param {NodeJS.WritableStream} [options.stderr] Standard error stream (status/spinner).
 * @param {Object} [options.env] Environment consulted for NO_COLOR.
 * @param {string|null} [options.model] Optional model name shown in the assistant header.
 * @returns {Object} Renderer API consumed by cli.mjs.
 */
export function createUI({stdout = process.stdout, stderr = process.stderr, env = process.env, model = null} = {}) {
    const outTTY = Boolean(stdout.isTTY);
    const noColor = env.NO_COLOR !== undefined && env.NO_COLOR !== '';
    const color = outTTY && !noColor;
    const spinnerEnabled = outTTY && !noColor;
    const paint = (code, text) => (color ? `\x1b[${code}m${text}${RESET}` : text);

    let modelName = model;
    let lastSpeaker = 'none';
    let spinner = null;

    function renderSpinner() {
        const elapsed = ((Date.now() - spinner.started) / 1000).toFixed(1);
        const text = `${SPINNER_FRAMES[spinner.frame]} thinking · round ${spinner.round}/${spinner.maxRounds} · ${elapsed}s`;
        stderr.write(`\r\x1b[2K${paint('2;36', text)}`);
    }

    function stopThinking() {
        if (!spinner) {
            return;
        }
        clearInterval(spinner.timer);
        spinner = null;
        stderr.write('\r\x1b[2K');
    }

    return {
        /** True when stdout is a TTY (header and TUI transcript apply). */
        tty: outTTY,
        /** True when ANSI colors are enabled. */
        color,
        /** True when the waiting status line can be drawn. */
        spinnerEnabled,

        /**
         * Print the compact startup header; no-op when stdout is not a TTY.
         * @param {Object} info Session presentation data.
         * @returns {boolean} Whether the header was printed.
         */
        header(info) {
            if (info?.model) {
                modelName = info.model;
            }
            if (!outTTY) {
                return false;
            }
            const brand = paint('36;1', '◆ omc-harness');
            const target = paint('36', `${info.provider}/${info.model}`);
            const modeColor = info.approvalMode === 'auto --yes' ? '33'
                : (info.approvalMode.startsWith('non-TTY') ? '31' : '36');
            const mode = paint(modeColor, info.approvalMode);
            stdout.write(`${brand} · ${target} · approvals ${mode}\n`);
            stdout.write(`${paint('2', `root ${info.root} · log ${info.sessionPath}`)}\n`);
            lastSpeaker = 'none';
            return true;
        },

        /**
         * Build the REPL input prompt string (styled on TTY, plain "> " otherwise).
         * @param {Object} [options] Prompt options.
         * @param {boolean} [options.leadingNewline] Prepend a blank line before the prompt on TTY.
         * @returns {string} Prompt string to write before waiting for input.
         */
        prompt({leadingNewline = false} = {}) {
            if (!outTTY) {
                return '> ';
            }
            const prefix = leadingNewline ? '\n' : '';
            return `${prefix}${paint('1;36', 'You ›')} `;
        },

        /** Print a dim hint line on stderr (TTY chrome). */
        hint(text) {
            stderr.write(`${paint('2', text)}\n`);
        },

        /**
         * Render one user message block on a TTY to visually separate it from assistant output.
         * @param {string} text Trimmed user prompt text.
         * @param {Object} [options] Rendering options.
         * @param {boolean} [options.replacePrevious] Clear the echoed REPL input lines first.
         * @param {string} [options.rawLine] Original untrimmed line echoed by readline (for wrap calculation).
         * @param {string} [options.promptText] Visible prompt prefix echoed before rawLine.
         */
        userMessage(text, {replacePrevious = false, rawLine = text, promptText = 'You › '} = {}) {
            if (!outTTY) {
                return;
            }
            if (replacePrevious) {
                // The terminal already echoed the typed line; only rewrite it
                // into the styled transcript when color/ANSI is available.
                if (!color) {
                    lastSpeaker = 'user';
                    return;
                }
                const cols = Math.max(1, Number(stdout.columns) || 80);
                const totalWidth = displayWidth(promptText) + displayWidth(rawLine);
                const rows = Math.max(1, Math.ceil(totalWidth / cols));
                stdout.write('\x1b[1A\r\x1b[2K'.repeat(rows));
            }
            else {
                stdout.write('\n');
            }
            const label = paint('1;36', '❯ You');
            const bar = paint('36', '┃');
            stdout.write(`${label}\n`);
            for (const line of String(text).split('\n')) {
                stdout.write(`${bar} ${line}\n`);
            }
            lastSpeaker = 'user';
        },

        /**
         * Print one assistant text block.
         * On TTY, prefixes each new assistant turn with a distinct header; on non-TTY, prints raw text.
         * @param {string} text Assistant response text.
         */
        assistantText(text) {
            if (!outTTY) {
                stdout.write(`${text}\n`);
                return;
            }
            if (lastSpeaker !== 'assistant') {
                const label = paint('1;32', '◆ Assistant');
                const suffix = modelName ? ` ${paint('2', `· ${modelName}`)}` : '';
                stdout.write(`\n${label}${suffix}\n`);
            }
            const body = String(text).replace(/\n+$/, '');
            stdout.write(`${body}\n`);
            lastSpeaker = 'assistant';
        },

        /** Print the arrow line for one tool call on stderr. */
        toolUse(use, root) {
            const line = `→ ${formatToolCall(use, root)}`;
            if (outTTY) {
                const gap = lastSpeaker !== 'tool' ? '\n' : '';
                stderr.write(`${gap}  ${paint('2;36', line)}\n`);
            }
            else {
                stderr.write(`${line}\n`);
            }
            lastSpeaker = 'tool';
        },

        /** Print a one-line summary for a failed tool result on stderr. */
        toolError(name, text) {
            const line = `✗ ${name}: ${text}`;
            if (outTTY) {
                stderr.write(`  ${paint('31', line)}\n`);
            }
            else {
                stderr.write(`${line}\n`);
            }
            lastSpeaker = 'tool';
        },

        /** Print a task or provider error on stderr. */
        error(message) {
            stderr.write(`${paint('31', `Error: ${message}`)}\n`);
            lastSpeaker = 'other';
        },

        /** Print the abort notice on stderr. */
        aborted() {
            stderr.write(`${paint('33', '(aborted)')}\n`);
            lastSpeaker = 'other';
        },

        /** Print the max-rounds notice on stderr. */
        maxRounds(rounds, context) {
            stderr.write(`${paint('33', `Stopped after ${rounds} rounds (max_rounds) [${context}].`)}\n`);
            lastSpeaker = 'other';
        },

        /**
         * Print the approval block and return the readline question prompt.
         * @param {Object} use Canonical tool_use block awaiting approval.
         * @param {string} root Workspace root.
         * @returns {string} Prompt text for rl.question.
         */
        approval(use, root) {
            const details = formatApproval(use, root);
            stdout.write(`\n${paint('1;33', `Approval required — ${use.name}`)}\n`);
            for (const line of details.lines) {
                stdout.write(`  ${line}\n`);
            }
            if (details.warning) {
                stdout.write(`${paint('31', details.warning)}\n`);
            }
            lastSpeaker = 'other';
            return `${paint('1', 'Approve? [y/N]')} `;
        },

        /** Print the cancellation notice at the approval prompt. */
        approvalCancelled() {
            stdout.write(`\n${paint('33', '(approval cancelled)')}\n`);
            lastSpeaker = 'other';
        },

        /**
         * Print the aligned /help table.
         * @param {Array<{command: string, description: string}>} commands Available commands.
         */
        slashHelp(commands) {
            const width = Math.max(...commands.map(entry => entry.command.length)) + 2;
            stdout.write(`${paint('1', 'Commands')}\n`);
            for (const entry of commands) {
                stdout.write(`  ${paint('36', entry.command.padEnd(width))}${entry.description}\n`);
            }
            lastSpeaker = 'other';
        },

        /**
         * Print aligned label/value pairs for /status.
         * @param {Array<[string, string]>} entries Status rows.
         */
        slashStatus(entries) {
            const width = Math.max(...entries.map(([label]) => label.length)) + 2;
            for (const [label, value] of entries) {
                stdout.write(`  ${paint('2', `${label}:`.padEnd(width))}${value}\n`);
            }
            lastSpeaker = 'other';
        },

        /** Print a dim informational line on stdout for slash-command feedback. */
        notice(text) {
            stdout.write(`${paint('2', text)}\n`);
            lastSpeaker = 'other';
        },

        /** Print a yellow warning line on stdout for slash-command feedback. */
        warning(text) {
            stdout.write(`${paint('33', text)}\n`);
            lastSpeaker = 'other';
        },

        /**
         * Start (or restart) the single-line waiting status on stderr.
         * @param {Object} [state] Round information for the status text.
         * @param {number} [state.round] 1-based model round of the current task.
         * @param {number} [state.maxRounds] Round cap displayed after the slash.
         */
        startThinking({round = 1, maxRounds = 32} = {}) {
            if (!spinnerEnabled) {
                return;
            }
            stopThinking();
            spinner = {round, maxRounds, started: Date.now(), frame: 0, timer: null};
            renderSpinner();
            spinner.timer = setInterval(() => {
                if (!spinner) {
                    return;
                }
                spinner.frame = (spinner.frame + 1) % SPINNER_FRAMES.length;
                renderSpinner();
            }, SPINNER_INTERVAL_MS);
            spinner.timer.unref?.();
        },

        /** Clear the waiting status line if one is active. */
        stopThinking,

        /** Stop transient UI state before process exit; safe to call repeatedly. */
        cleanup() {
            stopThinking();
        },
    };
}

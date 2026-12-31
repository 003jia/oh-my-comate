/**
 * Interactive harness CLI. Usage:
 * node harness/cli.mjs --provider <anthropic|openai> --model <id>
 *   [--base-url URL] [--root DIR] [--yes] [--max-rounds N] [prompt...]
 */
import {createInterface} from 'node:readline';
import {resolve} from 'node:path';
import {runAgentLoop} from './loop.mjs';
import {createToolExecutor} from './dispatch.mjs';
import {createAnthropicProvider} from './providers/anthropic.mjs';
import {createOpenAIProvider} from './providers/openai.mjs';
import {createSessionLog} from './session.mjs';
import {createUI} from './ui.mjs';

const PROVIDERS = {
    anthropic: {
        envKey: 'ANTHROPIC_API_KEY',
        envBase: 'ANTHROPIC_BASE_URL',
        defaultBaseUrl: 'https://api.anthropic.com',
        create: createAnthropicProvider,
    },
    openai: {
        envKey: 'OPENAI_API_KEY',
        envBase: 'OPENAI_BASE_URL',
        defaultBaseUrl: 'https://api.openai.com/v1',
        create: createOpenAIProvider,
    },
};

const DEFAULT_MAX_ROUNDS = 32;
const USAGE_HINT = 'Run with --help for usage.';
const EXIT = {ok: 0, error: 1, maxRounds: 2, interrupted: 130};

const HELP = `Usage:
  node harness/cli.mjs --provider <anthropic|openai> --model <model-id> [options] [prompt...]

Run one task from [prompt...], or start an interactive REPL ("> ") when no prompt
is given. In the REPL, /exit or Ctrl+D leaves, and Ctrl+C aborts the current run
(or exits when idle).

Options:
  --provider <name>   API provider: anthropic or openai (required)
  --model <id>        Model identifier, e.g. claude-sonnet-4-5 or deepseek-chat (required)
  --base-url <url>    API base URL (default: $ANTHROPIC_BASE_URL or https://api.anthropic.com;
                      $OPENAI_BASE_URL or https://api.openai.com/v1)
  --root <dir>        Workspace root (default: current working directory)
  --yes               Auto-approve every non-read-only tool (approval prompts disabled)
  --max-rounds <n>    Maximum model/tool rounds per prompt (default: 32)
  -h, --help          Show this help and exit

Environment:
  ANTHROPIC_API_KEY and ANTHROPIC_BASE_URL for --provider anthropic
  OPENAI_API_KEY and OPENAI_BASE_URL       for --provider openai
  A missing API key exits 1 and names the variable to set.

Approval:
  Non-read-only tools (EditSafe, BashEnhanced, StopTask) print their details and
  ask "Approve? [y/N]" (default: no). When stdin is not a TTY, they are denied
  unless --yes is passed. Ctrl+C while the prompt is open cancels that operation.

Exit codes:
  0    success, --help, or clean REPL exit (/exit or Ctrl+D)
  1    usage or configuration error, or a task/provider error
  2    --max-rounds reached in one-shot mode
  130  interrupted by Ctrl+C (one-shot run or idle REPL prompt)

Examples:
  ANTHROPIC_API_KEY=... node harness/cli.mjs --provider anthropic --model claude-sonnet-4-5 --yes "Read package.json and name the project"
  OPENAI_API_KEY=... node harness/cli.mjs --provider openai --model deepseek-chat --base-url https://api.deepseek.com/v1 "List the files under harness/"
  node harness/cli.mjs --provider anthropic --model claude-sonnet-4-5 --root ./my-project
`;

/** Parse argv into flags and a positional prompt. */
function parseArgs(argv) {
    if (argv.includes('--help') || argv.includes('-h')) {
        return {help: true, maxRounds: DEFAULT_MAX_ROUNDS, prompt: ''};
    }
    const flags = {maxRounds: DEFAULT_MAX_ROUNDS};
    const prompt = [];
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--yes') {
            flags.yes = true;
        }
        else if (['--provider', '--model', '--base-url', '--root', '--max-rounds'].includes(arg)) {
            const value = argv[++i];
            if (value === undefined) {
                throw new Error(`Missing value for ${arg}`);
            }
            if (arg === '--max-rounds') {
                if (!/^\d+$/.test(value) || Number.parseInt(value, 10) < 1) {
                    throw new Error('--max-rounds must be a positive integer');
                }
                flags.maxRounds = Number.parseInt(value, 10);
            }
            else {
                const key = {'--provider': 'provider', '--model': 'model', '--base-url': 'baseUrl', '--root': 'root'}[arg];
                flags[key] = value;
            }
        }
        else if (arg.startsWith('-') && arg !== '-') {
            throw new Error(`Unknown flag: ${arg}`);
        }
        else {
            prompt.push(arg);
        }
    }
    flags.prompt = prompt.join(' ');
    return flags;
}

/** Build the system prompt describing the tool contract and workspace. */
function systemPrompt(root) {
    return [
        'You are a coding agent running inside the oh-my-comate harness.',
        `Workspace root: ${root}.`,
        '',
        'Tools:',
        '- read: return an existing UTF-8 file in 64 KiB pages. Keep the returned snapshot and pass it',
        '  along with every field of metadata.next to continue paging.',
        '- EditSafe: replace an exact old_string with new_string using file_path and the snapshot from a',
        '  fresh read of the same file. Do not include line numbers. On a conflict, read again.',
        '- BashEnhanced: run a shell command (command, working_directory, run_in_background). Commands run',
        '  with local user privileges and are NOT sandboxed; show the actual command and working',
        '  directory, and use it only for approved shell operations.',
        '- WaitTask / StopTask: wait for or stop a background job by the task_id returned by BashEnhanced.',
        '',
        'read and EditSafe are confined to the workspace root. Never use shell commands to bypass a',
        'denied operation.',
        'When a tool result is an error, adjust the arguments instead of repeating the same call.',
        'Prefer small verifiable steps and report clearly when you are done or blocked.',
    ].join('\n');
}

const COMMANDS = [
    {command: '/help', description: 'Show this list of commands'},
    {command: '/status', description: 'Show provider, model, workspace root, session log and max rounds'},
    {command: '/clear', description: 'Clear the in-memory conversation context (session log is kept)'},
    {command: '/exit', description: 'Leave the REPL'},
];

function main() {
    let flags;
    try {
        flags = parseArgs(process.argv.slice(2));
    }
    catch (error) {
        console.error(`${error.message}\n${USAGE_HINT}`);
        process.exit(EXIT.error);
    }
    if (flags.help) {
        console.log(HELP);
        process.exit(EXIT.ok);
    }
    const spec = PROVIDERS[flags.provider];
    if (!spec) {
        console.error(`--provider must be one of: ${Object.keys(PROVIDERS).join(', ')}\n${USAGE_HINT}`);
        process.exit(EXIT.error);
    }
    const apiKey = process.env[spec.envKey];
    if (!apiKey) {
        console.error(`Missing API key: set ${spec.envKey} in the environment first.`);
        process.exit(EXIT.error);
    }
    if (!flags.model) {
        console.error(`--model is required, for example --model claude-sonnet-4-5 or --model deepseek-chat\n${USAGE_HINT}`);
        process.exit(EXIT.error);
    }
    const root = resolve(flags.root ?? process.cwd());
    const baseUrl = flags.baseUrl ?? process.env[spec.envBase] ?? spec.defaultBaseUrl;
    const context = `provider=${flags.provider}, model=${flags.model}, baseUrl=${baseUrl}`;
    const provider = spec.create({apiKey, model: flags.model, baseUrl});

    const interactiveTerminal = Boolean(process.stdin.isTTY && process.stdout.isTTY);
    const rl = createInterface({input: process.stdin, output: process.stdout, terminal: interactiveTerminal});
    const ui = createUI({stdout: process.stdout, stderr: process.stderr, env: process.env, model: flags.model});
    const approvalMode = flags.yes ? 'auto --yes' : (process.stdin.isTTY ? 'ask' : 'non-TTY auto-deny');
    const pendingLines = [];
    const waitingLines = [];
    let inputClosed = false;
    rl.on('line', line => {
        const waiter = waitingLines.shift();
        if (waiter) {
            waiter(line);
        }
        else {
            pendingLines.push(line);
        }
    });
    rl.on('close', () => {
        inputClosed = true;
        for (const waiter of waitingLines.splice(0)) {
            waiter(null);
        }
    });

    /**
     * Wait for the next stdin line, consuming buffered lines first.
     * @param {AbortSignal} [signal] Rejects with AbortError when cancelled.
     * @returns {Promise<string|null>} The line, or null at end of input.
     */
    function nextLine(signal) {
        if (signal?.aborted) {
            return Promise.reject(Object.assign(new Error('The operation was aborted'), {name: 'AbortError'}));
        }
        if (pendingLines.length) {
            return Promise.resolve(pendingLines.shift());
        }
        if (inputClosed) {
            return Promise.resolve(null);
        }
        return new Promise((resolve, reject) => {
            const waiter = line => {
                signal?.removeEventListener('abort', onAbort);
                resolve(line);
            };
            const onAbort = () => {
                const index = waitingLines.indexOf(waiter);
                if (index >= 0) {
                    waitingLines.splice(index, 1);
                }
                reject(Object.assign(new Error('The operation was aborted'), {name: 'AbortError'}));
            };
            waitingLines.push(waiter);
            signal?.addEventListener('abort', onAbort, {once: true});
        });
    }

    /**
     * Write a prompt and wait for one line.
     * @param {string} query Prompt text written to stdout.
     * @param {AbortSignal} [signal] Cancellation for approval prompts.
     * @returns {Promise<string|null>} The answer line, or null at end of input.
     */
    function ask(query, signal) {
        process.stdout.write(query);
        return nextLine(signal);
    }

    /**
     * Print the operation and ask unless globally approved or non-interactive.
     * Returns true when allowed, false when denied, or a reason string when the
     * denial needs an explanation for the model.
     */
    async function approve(use, signal) {
        if (flags.yes) {
            return true;
        }
        if (!process.stdin.isTTY) {
            return 'Operation denied: stdin is not a TTY, so approval cannot be requested. '
                + 'Re-run with --yes to auto-approve non-read-only tools.';
        }
        if (signal?.aborted) {
            return false;
        }
        const prompt = ui.approval(use, root);
        try {
            const answer = await ask(prompt, signal);
            if (answer === null) {
                return false;
            }
            return answer.trim().toLowerCase() === 'y';
        }
        catch (error) {
            if (error?.name === 'AbortError' || signal?.aborted) {
                pendingLines.length = 0;
                ui.approvalCancelled();
                return 'Cancelled by user';
            }
            throw error;
        }
    }

    const executor = createToolExecutor({root, approve});
    const sessionId = new Date().toISOString().replace(/[:.]/g, '-');
    const log = createSessionLog({dir: resolve(root, '.harness', 'sessions'), id: sessionId});
    if (ui.tty) {
        ui.header({provider: flags.provider, model: flags.model, root, approvalMode, sessionPath: log.path});
        if (flags.yes) {
            ui.hint('Approval prompts disabled (--yes): edit and command tools run without confirmation.');
        }
    }
    else {
        if (flags.yes) {
            console.error('Approval prompts disabled (--yes): edit and command tools run without confirmation.');
        }
        else if (!process.stdin.isTTY) {
            console.error('stdin is not a TTY: edit and command tools are auto-denied. '
                + 'Pass --yes to auto-approve non-read-only tools.');
        }
        console.error(`Session log: ${log.path}`);
    }
    const messages = [];
    const system = systemPrompt(root);
    let active = null;

    /**
     * Run one user instruction through the agent loop, printing as it goes.
     * @returns {Promise<'ok'|'max_rounds'|'aborted'|'error'>} Task outcome.
     */
    async function runTask(text, rawLine = text) {
        messages.push({role: 'user', content: text});
        log.record({type: 'user', content: text});
        ui.userMessage(text, {replacePrevious: !flags.prompt && interactiveTerminal, rawLine});
        const controller = new AbortController();
        active = controller;
        let round = 0;
        const thinkingProvider = {
            name: provider.name,
            async complete(request) {
                round++;
                ui.startThinking({round, maxRounds: flags.maxRounds});
                try {
                    return await provider.complete(request);
                }
                finally {
                    ui.stopThinking();
                }
            },
        };
        try {
            const outcome = await runAgentLoop({
                provider: thinkingProvider,
                system,
                messages,
                tools: executor.tools,
                execute: executor.execute,
                maxRounds: flags.maxRounds,
                signal: controller.signal,
                onEvent(event) {
                    if (event.type === 'assistant') {
                        for (const block of event.message.content) {
                            if (block.type === 'text' && block.text.trim()) {
                                ui.assistantText(block.text);
                            }
                            else if (block.type === 'tool_use') {
                                ui.toolUse(block, root);
                            }
                        }
                        log.record({type: 'assistant', content: event.message.content, stopReason: event.message.stopReason});
                    }
                    else {
                        if (event.message.isError) {
                            ui.toolError(event.message.name, event.message.text.split('\n')[0].slice(0, 200));
                        }
                        log.record({type: 'tool', ...event.message});
                    }
                },
            });
            if (outcome.stopReason === 'max_rounds') {
                ui.maxRounds(outcome.rounds, context);
                return 'max_rounds';
            }
            return 'ok';
        }
        catch (error) {
            if (controller.signal.aborted) {
                ui.aborted();
                return 'aborted';
            }
            ui.error(`${error?.message ?? error} [${context}]`);
            return 'error';
        }
        finally {
            ui.stopThinking();
            active = null;
        }
    }

    const onSigint = () => {
        if (active) {
            active.abort();
        }
        else {
            ui.cleanup();
            rl.close();
            executor.close();
            process.exit(EXIT.interrupted);
        }
    };
    rl.on('SIGINT', onSigint);
    process.on('SIGINT', onSigint);
    process.once('exit', () => {
        ui.cleanup();
        executor.close();
    });

    /** Wait for piped stdout to drain so final output is not truncated by process.exit. */
    function flushOut() {
        return new Promise(resolveOut => process.stdout.write('', resolveOut));
    }

    const statusExit = {
        ok: EXIT.ok,
        max_rounds: EXIT.maxRounds,
        aborted: EXIT.interrupted,
        error: EXIT.error,
    };

    /** Handle a REPL slash command; returns 'exit' to leave the loop. */
    function handleSlashCommand(text) {
        if (text === '/help') {
            ui.slashHelp(COMMANDS);
            return 'continue';
        }
        if (text === '/exit') {
            return 'exit';
        }
        if (text === '/clear') {
            messages.length = 0;
            ui.notice('Context cleared (in-memory messages only; session log kept).');
            return 'continue';
        }
        if (text === '/status') {
            ui.slashStatus([
                ['provider', flags.provider],
                ['model', flags.model],
                ['root', root],
                ['session', log.path],
                ['max rounds', String(flags.maxRounds)],
                ['approval', approvalMode],
                ['messages', String(messages.length)],
            ]);
            return 'continue';
        }
        ui.warning(`Unknown command: ${text}. Type /help for commands.`);
        return 'continue';
    }

    return (async () => {
        if (flags.prompt) {
            const status = await runTask(flags.prompt);
            ui.cleanup();
            rl.close();
            executor.close();
            await flushOut();
            process.exit(statusExit[status] ?? EXIT.error);
        }
        if (ui.tty) {
            ui.hint('Type a request · /help for commands · /exit to quit · Ctrl-C aborts a run.');
        }
        else {
            console.error('oh-my-comate harness. Type a request, /exit to quit, Ctrl-C aborts the current run.');
        }
        let needPromptGap = true;
        while (true) {
            let line;
            try {
                line = await ask(ui.prompt({leadingNewline: needPromptGap}));
            }
            catch {
                break;
            }
            if (line === null) {
                break;
            }
            const text = line.trim();
            if (!text) {
                needPromptGap = false;
                continue;
            }
            needPromptGap = true;
            if (text.startsWith('/')) {
                if (handleSlashCommand(text) === 'exit') {
                    break;
                }
                continue;
            }
            await runTask(text, line);
        }
        ui.cleanup();
        rl.close();
        executor.close();
        await flushOut();
        process.exit(EXIT.ok);
    })();
}

main();

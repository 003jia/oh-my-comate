import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

const cli = fileURLToPath(new URL('./cli.mjs', import.meta.url));
const API_KEY = 'sk-acceptance-secret-must-not-leak';

/** Environment with every provider credential removed, so tests never touch real keys. */
function cleanEnv(extra = {}) {
    const env = {...process.env};
    for (const key of Object.keys(env)) {
        if (/^(ANTHROPIC|OPENAI|DEEPSEEK)_/i.test(key)) {
            delete env[key];
        }
    }
    return {...env, ...extra};
}

/** Run the CLI to completion with stdin either ended ('') or left open (null). */
function runCli(args, {env = {}, input = '', timeoutMs = 20000, nodeArgs = []} = {}) {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [...nodeArgs, cli, ...args], {
            env: cleanEnv(env),
            stdio: ['pipe', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        let timedOut = false;
        const timer = setTimeout(() => {
            timedOut = true;
            child.kill('SIGKILL');
        }, timeoutMs);
        child.stdout.on('data', chunk => { stdout += chunk; });
        child.stderr.on('data', chunk => { stderr += chunk; });
        child.once('error', error => {
            clearTimeout(timer);
            reject(error);
        });
        child.once('close', (code, signal) => {
            clearTimeout(timer);
            resolve({code, signal, stdout, stderr, timedOut});
        });
        if (input !== null) {
            child.stdin.end(input);
        }
    });
}

/** Spawn a long-lived interactive CLI (open stdin pipe) with polling helpers. */
function startCli(t, args, {env = {}, nodeArgs = []} = {}) {
    const child = spawn(process.execPath, [...nodeArgs, cli, ...args], {
        env: cleanEnv(env),
        stdio: ['pipe', 'pipe', 'pipe'],
    });
    t.after(() => {
        if (child.exitCode === null && child.signalCode === null) {
            child.kill('SIGKILL');
        }
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const closed = new Promise(resolve => child.once('close', (code, signal) => resolve({code, signal})));
    return {
        child,
        write(text) { child.stdin.write(text); },
        get output() { return {stdout, stderr}; },
        waitFor(predicate, label, timeoutMs = 10000) {
            return new Promise((resolve, reject) => {
                const started = Date.now();
                const tick = () => {
                    if (predicate({stdout, stderr})) {
                        resolve();
                    }
                    else if (Date.now() - started > timeoutMs) {
                        reject(new Error(
                            `Timed out waiting for ${label}.\nstdout: ${JSON.stringify(stdout)}\nstderr: ${JSON.stringify(stderr)}`,
                        ));
                    }
                    else {
                        setTimeout(tick, 20);
                    }
                };
                tick();
            });
        },
        async waitForExit(timeoutMs = 10000) {
            let timer;
            const timeout = new Promise((_, reject) => {
                timer = setTimeout(() => {
                    child.kill('SIGKILL');
                    reject(new Error(
                        `CLI did not exit within ${timeoutMs}ms.\nstdout: ${JSON.stringify(stdout)}\nstderr: ${JSON.stringify(stderr)}`,
                    ));
                }, timeoutMs);
            });
            try {
                return await Promise.race([closed, timeout]);
            }
            finally {
                clearTimeout(timer);
            }
        },
    };
}

/**
 * Local OpenAI/Anthropic-compatible stub. The handler receives
 * (record, index) and returns {payload} | {status, contentType, rawBody} | {hang: true}.
 */
async function startFakeServer(t, handler) {
    const requests = [];
    const held = [];
    const server = createServer((request, response) => {
        const chunks = [];
        request.on('data', chunk => chunks.push(chunk));
        request.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            let body = raw;
            try {
                body = raw ? JSON.parse(raw) : null;
            }
            catch {
                // Keep the raw text for diagnostics.
            }
            const record = {method: request.method, url: request.url, headers: request.headers, body};
            requests.push(record);
            let reply;
            try {
                reply = handler(record, requests.length - 1);
            }
            catch (error) {
                reply = {status: 500, contentType: 'text/plain', rawBody: String(error?.stack ?? error)};
            }
            if (reply?.hang) {
                held.push(response);
                return;
            }
            response.writeHead(reply?.status ?? 200, {'content-type': reply?.contentType ?? 'application/json'});
            response.end(reply?.rawBody ?? JSON.stringify(reply?.payload ?? {}));
        });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => {
        for (const response of held) {
            response.destroy();
        }
        server.closeAllConnections?.();
        server.close(resolve);
    }));
    return {baseUrl: `http://127.0.0.1:${server.address().port}`, requests};
}

/** Fresh workspace whose path contains a space, to exercise path handling. */
function workSpace(t) {
    const temp = mkdtempSync(join(tmpdir(), 'omc-cli-acceptance-'));
    t.after(() => rmSync(temp, {recursive: true, force: true}));
    const root = join(temp, 'work space');
    mkdirSync(root);
    return root;
}

/** Build an OpenAI chat-completions payload. */
function chatPayload({content = null, toolCalls = [], finishReason = 'stop'}) {
    const message = {role: 'assistant', content};
    if (toolCalls.length) {
        message.tool_calls = toolCalls.map(call => ({
            id: call.id,
            type: 'function',
            function: {
                name: call.name,
                arguments: typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments),
            },
        }));
    }
    return {choices: [{message, finish_reason: finishReason}]};
}

const toolReply = toolCalls => ({payload: chatPayload({toolCalls, finishReason: 'tool_calls'})});
const textReply = content => ({payload: chatPayload({content, finishReason: 'stop'})});

/** Read every JSONL session log under <root>/.harness/sessions. */
function sessionFiles(root) {
    const dir = join(root, '.harness', 'sessions');
    if (!existsSync(dir)) {
        return [];
    }
    return readdirSync(dir).filter(name => name.endsWith('.jsonl')).map(name => {
        const path = join(dir, name);
        const raw = readFileSync(path, 'utf8');
        const entries = raw.split('\n').filter(Boolean).map(line => JSON.parse(line));
        return {name, path, raw, entries};
    });
}

test('missing API key exits 1 and names the environment variable to set', async t => {
    const root = workSpace(t);
    const anthropic = await runCli(['--provider', 'anthropic', '--model', 'claude-test', '--root', root, 'hi']);
    assert.equal(anthropic.code, 1);
    assert.match(anthropic.stderr, /ANTHROPIC_API_KEY/);
    const openai = await runCli(['--provider', 'openai', '--model', 'gpt-test', '--root', root, 'hi']);
    assert.equal(openai.code, 1);
    assert.match(openai.stderr, /OPENAI_API_KEY/);
    const keyBeforeModel = await runCli(['--provider', 'openai', '--root', root, 'hi']);
    assert.equal(keyBeforeModel.code, 1);
    assert.match(keyBeforeModel.stderr, /OPENAI_API_KEY/, 'a missing key is reported before a missing --model');
});

test('invalid provider or missing model exits 1 with guidance', async t => {
    const root = workSpace(t);
    const badProvider = await runCli(['--provider', 'bogus', '--model', 'x', '--root', root, 'hi']);
    assert.equal(badProvider.code, 1);
    assert.match(badProvider.stderr, /anthropic/i);
    assert.match(badProvider.stderr, /openai/i);
    const noModel = await runCli(['--provider', 'openai', '--root', root, 'hi'], {env: {OPENAI_API_KEY: API_KEY}});
    assert.equal(noModel.code, 1);
    assert.match(noModel.stderr, /--model/);
});

test('single-shot run executes a read-only tool, prints the reply, logs every entry and exits with stdin open', {timeout: 20000}, async t => {
    const root = workSpace(t);
    writeFileSync(join(root, 'note.txt'), 'integration-ok\n');
    const server = await startFakeServer(t, (request, index) => index === 0
        ? toolReply([{id: 'call_read', name: 'read', arguments: {file_path: 'note.txt'}}])
        : textReply('INTEGRATION_DONE'));

    const outcome = await runCli([
        '--provider', 'openai', '--model', 'gpt-test', '--base-url', server.baseUrl, '--root', root,
        'read the note',
    ], {env: {OPENAI_API_KEY: API_KEY}, input: null});

    assert.equal(outcome.timedOut, false, 'a prompt argument must run once and exit without waiting for stdin');
    assert.equal(outcome.code, 0, outcome.stderr);
    assert.match(outcome.stdout, /INTEGRATION_DONE/);
    assert.equal(server.requests.length, 2);

    const [first, second] = server.requests;
    assert.equal(first.method, 'POST');
    assert.equal(first.url, '/chat/completions');
    assert.equal(first.headers.authorization, `Bearer ${API_KEY}`);
    assert.equal(first.body.model, 'gpt-test');
    assert.equal(first.body.messages[0].role, 'system');
    assert.ok(first.body.messages[0].content.includes(root), 'system prompt names the workspace root');
    assert.match(first.body.messages[0].content, /^- read: /m);
    assert.deepEqual(first.body.messages.at(-1), {role: 'user', content: 'read the note'});
    assert.deepEqual(
        first.body.tools.map(tool => tool.function.name).sort(),
        ['BashEnhanced', 'EditSafe', 'StopTask', 'WaitTask', 'WebSearch', 'read'],
    );
    const toolMessage = second.body.messages.find(message => message.role === 'tool');
    assert.equal(toolMessage.tool_call_id, 'call_read');
    assert.match(toolMessage.content, /integration-ok/);

    const files = sessionFiles(root);
    assert.equal(files.length, 1);
    assert.ok(files[0].name.endsWith('.jsonl'));
    assert.match(files[0].name, /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}/, 'session logs are named after a timestamp');
    assert.deepEqual(files[0].entries.map(entry => entry.type), ['user', 'assistant', 'tool', 'assistant']);
    const [user, assistant, tool, final] = files[0].entries;
    assert.equal(user.content, 'read the note');
    assert.equal(assistant.stopReason, 'tool_use');
    assert.equal(assistant.content[0].type, 'tool_use');
    assert.equal(assistant.content[0].name, 'read');
    assert.equal(assistant.content[0].input.file_path, 'note.txt');
    assert.equal(tool.toolUseId, 'call_read');
    assert.equal(tool.name, 'read');
    assert.equal(tool.isError, false);
    assert.match(tool.text, /integration-ok/);
    assert.equal(final.stopReason, 'end_turn');
    assert.match(JSON.stringify(final.content), /INTEGRATION_DONE/);
    for (const entry of files[0].entries) {
        assert.equal(typeof entry.ts, 'number');
    }

    const everything = [outcome.stdout, outcome.stderr, files[0].raw].join('\n');
    assert.equal(everything.includes(API_KEY), false, 'the API key must never be printed or logged');
    assert.match(outcome.stderr, /Session log: /);
});

test('--yes auto-approves destructive tools without prompting', {timeout: 20000}, async t => {
    const root = workSpace(t);
    const server = await startFakeServer(t, (request, index) => index === 0
        ? toolReply([{id: 'call_bash', name: 'BashEnhanced', arguments: {command: 'printf approved > out.txt'}}])
        : textReply('AUTO_APPROVED_DONE'));

    const outcome = await runCli([
        '--provider', 'openai', '--model', 'gpt-test', '--base-url', server.baseUrl, '--root', root,
        '--yes', 'run it',
    ], {env: {OPENAI_API_KEY: API_KEY}});

    assert.equal(outcome.code, 0, outcome.stderr);
    assert.equal(readFileSync(join(root, 'out.txt'), 'utf8'), 'approved');
    assert.match(outcome.stdout, /AUTO_APPROVED_DONE/);
    assert.doesNotMatch(outcome.stderr, /Approve\?/);
    assert.equal(server.requests.length, 2);
    const toolMessage = server.requests[1].body.messages.find(message => message.role === 'tool');
    assert.equal(toolMessage.tool_call_id, 'call_bash');
    const toolEntry = sessionFiles(root)[0].entries.find(entry => entry.type === 'tool');
    assert.equal(toolEntry.toolUseId, 'call_bash');
    assert.equal(toolEntry.isError, false);
});

test('non-TTY without --yes denies the tool and the loop continues', {timeout: 20000}, async t => {
    const root = workSpace(t);
    const server = await startFakeServer(t, (request, index) => index === 0
        ? toolReply([{id: 'call_denied', name: 'BashEnhanced', arguments: {command: 'printf denied > out.txt'}}])
        : textReply('DENIED_BUT_DONE'));

    const outcome = await runCli([
        '--provider', 'openai', '--model', 'gpt-test', '--base-url', server.baseUrl, '--root', root,
        'run it',
    ], {env: {OPENAI_API_KEY: API_KEY}});

    assert.equal(outcome.code, 0, outcome.stderr);
    assert.equal(existsSync(join(root, 'out.txt')), false, 'a denied command must not run');
    assert.match(outcome.stdout, /DENIED_BUT_DONE/);
    assert.equal(server.requests.length, 2, 'the denial is fed back to the model instead of ending the run');
    const toolMessage = server.requests[1].body.messages.find(message => message.role === 'tool');
    assert.equal(toolMessage.tool_call_id, 'call_denied');
    assert.match(toolMessage.content, /denied/i);
    assert.match(outcome.stderr, /denied/i, 'an error tool result gets a one-line summary on stderr');
    const toolEntry = sessionFiles(root)[0].entries.find(entry => entry.type === 'tool');
    assert.equal(toolEntry.isError, true);
    assert.match(toolEntry.text, /denied/i);
});

test('REPL prints "> " prompts, ignores blank lines and exits 0 on /exit', {timeout: 15000}, async t => {
    const root = workSpace(t);
    const proc = startCli(t, ['--provider', 'openai', '--model', 'gpt-test', '--root', root], {
        env: {OPENAI_API_KEY: API_KEY},
    });
    await proc.waitFor(({stdout}) => stdout.includes('> '), 'first prompt');
    proc.write('\n');
    await proc.waitFor(({stdout}) => stdout.split('> ').length >= 3, 'a second prompt after a blank line');
    proc.write('/exit\n');
    const {code} = await proc.waitForExit();
    assert.equal(code, 0);
});

test('REPL runs a task, prints the reply and writes the session log before /exit', {timeout: 20000}, async t => {
    const root = workSpace(t);
    const server = await startFakeServer(t, () => textReply('REPL_DONE'));
    const proc = startCli(t, [
        '--provider', 'openai', '--model', 'gpt-test', '--base-url', server.baseUrl, '--root', root,
    ], {env: {OPENAI_API_KEY: API_KEY}});
    await proc.waitFor(({stdout}) => stdout.includes('> '), 'first prompt');
    proc.write('hello repl\n');
    await proc.waitFor(({stdout}) => stdout.includes('REPL_DONE'), 'reply text');
    await proc.waitFor(({stdout}) => stdout.split('> ').length >= 3, 'a prompt after the task');
    proc.write('/exit\n');
    const {code} = await proc.waitForExit();
    assert.equal(code, 0);
    assert.equal(server.requests.length, 1);
    assert.equal(server.requests[0].body.messages.at(-1).content, 'hello repl');
    const files = sessionFiles(root);
    assert.equal(files.length, 1);
    assert.deepEqual(files[0].entries.map(entry => entry.type), ['user', 'assistant']);
    assert.equal(files[0].entries[0].content, 'hello repl');
    assert.match(JSON.stringify(files[0].entries[1].content), /REPL_DONE/);
});

test('SIGINT at the prompt exits cleanly with the interrupt status code', {timeout: 15000}, async t => {
    const root = workSpace(t);
    const proc = startCli(t, ['--provider', 'openai', '--model', 'gpt-test', '--root', root], {
        env: {OPENAI_API_KEY: API_KEY},
    });
    await proc.waitFor(({stdout}) => stdout.includes('> '), 'prompt');
    proc.child.kill('SIGINT');
    const {code, signal} = await proc.waitForExit();
    assert.equal(signal, null, 'the CLI must handle SIGINT itself instead of dying from the default action');
    assert.equal(code, 130);
});

test('SIGINT during a one-shot run aborts and exits 130', {timeout: 15000}, async t => {
    const root = workSpace(t);
    const server = await startFakeServer(t, () => ({hang: true}));
    const proc = startCli(t, [
        '--provider', 'openai', '--model', 'gpt-test', '--base-url', server.baseUrl, '--root', root, 'slow',
    ], {env: {OPENAI_API_KEY: API_KEY}});
    await proc.waitFor(() => server.requests.length === 1, 'the request to reach the provider');
    proc.child.kill('SIGINT');
    const {code, signal} = await proc.waitForExit();
    assert.equal(signal, null);
    assert.equal(code, 130);
    assert.match(proc.output.stderr, /\(aborted\)/);
    assert.equal(server.requests.length, 1);
});

test('SIGINT during a run aborts the request and returns to the prompt', {timeout: 20000}, async t => {
    const root = workSpace(t);
    const server = await startFakeServer(t, () => ({hang: true}));
    const proc = startCli(t, [
        '--provider', 'openai', '--model', 'gpt-test', '--base-url', server.baseUrl, '--root', root,
    ], {env: {OPENAI_API_KEY: API_KEY}});
    await proc.waitFor(({stdout}) => stdout.includes('> '), 'first prompt');
    proc.write('slow task\n');
    await proc.waitFor(() => server.requests.length === 1, 'the request to reach the provider');
    proc.child.kill('SIGINT');
    await proc.waitFor(({stderr}) => stderr.includes('(aborted)'), 'the abort notice');
    await proc.waitFor(({stdout}) => stdout.split('> ').length >= 3, 'a prompt after aborting');
    proc.write('/exit\n');
    const {code} = await proc.waitForExit();
    assert.equal(code, 0);
    assert.equal(server.requests.length, 1, 'an aborted run must not start another request');
    const files = sessionFiles(root);
    assert.equal(files.length, 1);
    assert.equal(files[0].entries[0].type, 'user');
    assert.equal(files[0].entries[0].content, 'slow task');
});

test('OPENAI_BASE_URL is honored and --base-url takes precedence', {timeout: 20000}, async t => {
    const root = workSpace(t);
    const server = await startFakeServer(t, () => textReply('BASE_URL_OK'));
    const viaEnv = await runCli(['--provider', 'openai', '--model', 'gpt-test', '--root', root, 'hi'], {
        env: {OPENAI_API_KEY: API_KEY, OPENAI_BASE_URL: server.baseUrl},
    });
    assert.equal(viaEnv.code, 0, viaEnv.stderr);
    assert.match(viaEnv.stdout, /BASE_URL_OK/);
    assert.equal(server.requests.length, 1);

    const viaFlag = await runCli([
        '--provider', 'openai', '--model', 'gpt-test', '--root', root, '--base-url', server.baseUrl, 'hi',
    ], {env: {OPENAI_API_KEY: API_KEY, OPENAI_BASE_URL: 'http://127.0.0.1:1'}});
    assert.equal(viaFlag.code, 0, viaFlag.stderr);
    assert.match(viaFlag.stdout, /BASE_URL_OK/);
    assert.equal(server.requests.length, 2);
});

test('anthropic provider uses ANTHROPIC_API_KEY and ANTHROPIC_BASE_URL', {timeout: 20000}, async t => {
    const root = workSpace(t);
    const server = await startFakeServer(t, () => ({
        payload: {content: [{type: 'text', text: 'ANTHROPIC_OK'}], stop_reason: 'end_turn'},
    }));
    const outcome = await runCli([
        '--provider', 'anthropic', '--model', 'claude-test', '--root', root, 'hi there',
    ], {env: {ANTHROPIC_API_KEY: API_KEY, ANTHROPIC_BASE_URL: server.baseUrl}});
    assert.equal(outcome.code, 0, outcome.stderr);
    assert.match(outcome.stdout, /ANTHROPIC_OK/);
    assert.equal(server.requests.length, 1);
    const [request] = server.requests;
    assert.equal(request.method, 'POST');
    assert.equal(request.url, '/v1/messages');
    assert.equal(request.headers['x-api-key'], API_KEY);
    assert.equal(request.headers['anthropic-version'], '2023-06-01');
    assert.equal(request.body.model, 'claude-test');
    assert.equal(request.body.messages.at(-1).content, 'hi there');
    assert.ok(Array.isArray(request.body.tools));
    assert.equal(request.body.tools.length, 6);
    assert.ok(request.body.tools.every(tool => tool.name && tool.input_schema));
    assert.equal(outcome.stderr.includes(API_KEY), false);
});

test('provider HTTP errors surface a readable message and exit 1 without leaking the key', {timeout: 20000}, async t => {
    const root = workSpace(t);
    const server = await startFakeServer(t, () => ({
        status: 500, contentType: 'text/plain', rawBody: 'upstream exploded',
    }));
    const outcome = await runCli([
        '--provider', 'openai', '--model', 'gpt-test', '--base-url', server.baseUrl, '--root', root, 'hi',
    ], {env: {OPENAI_API_KEY: API_KEY}});
    assert.equal(outcome.code, 1);
    assert.match(outcome.stderr, /Error/);
    assert.match(outcome.stderr, /OpenAI-compatible API 500: upstream exploded/);
    assert.match(outcome.stderr, /provider=openai, model=gpt-test/);
    assert.equal(outcome.stderr.includes(API_KEY), false);
    assert.equal(outcome.stdout.includes(API_KEY), false);
    assert.equal(sessionFiles(root).some(file => file.raw.includes(API_KEY)), false);
});

test('--max-rounds bounds the run and reports max_rounds', {timeout: 20000}, async t => {
    const root = workSpace(t);
    writeFileSync(join(root, 'note.txt'), 'loop forever\n');
    const server = await startFakeServer(t, () => toolReply([
        {id: 'call_loop', name: 'read', arguments: {file_path: 'note.txt'}},
    ]));
    const outcome = await runCli([
        '--provider', 'openai', '--model', 'gpt-test', '--base-url', server.baseUrl, '--root', root,
        '--max-rounds', '2', 'keep reading',
    ], {env: {OPENAI_API_KEY: API_KEY}});
    assert.equal(outcome.timedOut, false);
    assert.match(outcome.stderr, /max_rounds/);
    assert.equal(server.requests.length, 2);
    assert.equal(outcome.code, 2, 'reaching --max-rounds in one-shot mode has a dedicated exit code');
});

test('--help exits 0 and documents the CLI contract', async () => {
    const outcome = await runCli(['--help']);
    assert.equal(outcome.code, 0);
    assert.match(outcome.stdout, /--provider/);
    assert.match(outcome.stdout, /--model/);
    assert.match(outcome.stdout, /--yes/);
    assert.match(outcome.stdout, /Approve\? \[y\/N\]/);
});

// The TUI (header, color, spinner) and the approval prompt are only reachable when
// stdin/stdout look like a TTY. Pseudo-terminals are unavailable in some sandboxes,
// so a preload shim swaps stdin for an isTTY PassThrough, marks stdout as a TTY,
// and can feed scripted input lines or answer "Approve? [y/N]" as soon as the
// prompt is written. The CLI's own TUI, readline and approval code paths still run.
const TTY_SHIM = `
import {PassThrough} from 'node:stream';
const input = new PassThrough();
input.isTTY = true;
input.setRawMode = () => {};
Object.defineProperty(process, 'stdin', {value: input, configurable: true});
Object.defineProperty(process.stdout, 'isTTY', {value: true, configurable: true});
Object.defineProperty(process.stdout, 'columns', {value: 120, configurable: true});
Object.defineProperty(process.stdout, 'rows', {value: 40, configurable: true});
const answer = process.env.CLI_TEST_TTY_ANSWER ?? '';
const script = process.env.CLI_TEST_TTY_INPUT ?? '';
const originalWrite = process.stdout.write.bind(process.stdout);
let sent = false;
process.stdout.write = (chunk, ...args) => {
    const result = originalWrite(chunk, ...args);
    if (!sent && String(chunk).includes('Approve? [y/N]')) {
        sent = true;
        setImmediate(() => input.write(answer + '\\n'));
    }
    return result;
};
if (script) {
    setImmediate(() => input.write(script));
}
`;
const TTY_IMPORT = `data:text/javascript;base64,${Buffer.from(TTY_SHIM, 'utf8').toString('base64')}`;

const stripAnsi = text => text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');

/** Run the CLI with a simulated TTY (stdin + stdout) and optional scripted lines. */
function runTty(args, {env = {}, script = '', timeoutMs = 20000} = {}) {
    return runCli(args, {
        env: {NO_COLOR: '', ...env, ...(script ? {CLI_TEST_TTY_INPUT: script} : {})},
        nodeArgs: ['--import', TTY_IMPORT],
        timeoutMs,
    });
}

/** Spawn a long-lived CLI with a simulated TTY for signal and spinner checks. */
function startTty(t, args, {env = {}, script = ''} = {}) {
    return startCli(t, args, {
        env: {NO_COLOR: '', ...env, ...(script ? {CLI_TEST_TTY_INPUT: script} : {})},
        nodeArgs: ['--import', TTY_IMPORT],
    });
}

/** Run one single-shot CLI invocation with a simulated TTY and an approval answer. */
function runTtyCli(args, answer, env) {
    return runCli(args, {
        env: {NO_COLOR: '', ...env, CLI_TEST_TTY_ANSWER: answer},
        nodeArgs: ['--import', TTY_IMPORT],
    });
}

const approvalPrompts = text => (text.match(/Approve\? \[y\/N\]/g) ?? []).length;

test('interactive approval shows the BashEnhanced command and directory; "y" runs it', {timeout: 20000}, async t => {
    const root = workSpace(t);
    const server = await startFakeServer(t, (request, index) => index === 0
        ? toolReply([{id: 'call_tty', name: 'BashEnhanced', arguments: {command: 'printf tty-approved > approved.txt'}}])
        : textReply('TTY_APPROVED'));
    const outcome = await runTtyCli([
        '--provider', 'openai', '--model', 'gpt-test', '--base-url', server.baseUrl, '--root', root, 'run it',
    ], 'y', {OPENAI_API_KEY: API_KEY});

    assert.equal(outcome.code, 0, outcome.stderr);
    assert.equal(readFileSync(join(root, 'approved.txt'), 'utf8'), 'tty-approved');
    assert.equal(approvalPrompts(outcome.stdout), 1);
    const terminal = outcome.stdout + outcome.stderr;
    assert.match(terminal, /Approval required — BashEnhanced/);
    assert.match(outcome.stdout, /\x1b\[1;33mApproval required — BashEnhanced\x1b\[0m/, 'TTY approval title is styled');
    assert.match(outcome.stdout,
        /\x1b\[31mWARNING: BashEnhanced runs with your user privileges and is NOT sandboxed\.\x1b\[0m/);
    assert.match(stripAnsi(outcome.stdout), /^◆ omc-harness · openai\/gpt-test · approvals ask\n/m);
    assert.ok(terminal.includes('command: $ printf tty-approved > approved.txt'), 'prompt names the command');
    assert.ok(terminal.includes('working_directory:') && terminal.includes(root), 'prompt names the working directory');
    assert.match(outcome.stdout, /TTY_APPROVED/);
    const toolEntry = sessionFiles(root)[0].entries.find(entry => entry.type === 'tool');
    assert.equal(toolEntry.isError, false);
});

test('interactive approval defaults to deny when the answer is empty', {timeout: 20000}, async t => {
    const root = workSpace(t);
    const server = await startFakeServer(t, (request, index) => index === 0
        ? toolReply([{id: 'call_deny', name: 'BashEnhanced', arguments: {command: 'printf should-not-exist > denied.txt'}}])
        : textReply('TTY_DENIED_DONE'));
    const outcome = await runTtyCli([
        '--provider', 'openai', '--model', 'gpt-test', '--base-url', server.baseUrl, '--root', root, 'run it',
    ], '', {OPENAI_API_KEY: API_KEY});

    assert.equal(outcome.code, 0, outcome.stderr);
    assert.equal(existsSync(join(root, 'denied.txt')), false);
    assert.equal(approvalPrompts(outcome.stdout), 1);
    assert.match(outcome.stdout, /\x1b\[1;33mApproval required — BashEnhanced\x1b\[0m/);
    assert.match(outcome.stdout,
        /\x1b\[31mWARNING: BashEnhanced runs with your user privileges and is NOT sandboxed\.\x1b\[0m/);
    assert.match(outcome.stdout, /TTY_DENIED_DONE/);
    const toolMessage = server.requests[1].body.messages.find(message => message.role === 'tool');
    assert.match(toolMessage.content, /denied/i);
    const toolEntry = sessionFiles(root)[0].entries.find(entry => entry.type === 'tool');
    assert.equal(toolEntry.isError, true);
});

test('read runs without approval while EditSafe prompts with the file path and edits after "y"', {timeout: 20000}, async t => {
    const root = workSpace(t);
    writeFileSync(join(root, 'note.txt'), 'before\n');
    let readSnapshot;
    const server = await startFakeServer(t, (request, index) => {
        if (index === 0) {
            return toolReply([{id: 'call_read', name: 'read', arguments: {file_path: 'note.txt'}}]);
        }
        if (index === 1) {
            const toolMessage = request.body.messages.find(message => message.role === 'tool' && message.tool_call_id === 'call_read');
            readSnapshot = /^snapshot: ([\w-]+)/m.exec(toolMessage?.content ?? '')?.[1];
            return toolReply([{id: 'call_edit', name: 'EditSafe', arguments: {
                file_path: 'note.txt', snapshot: readSnapshot, old_string: 'before', new_string: 'after',
            }}]);
        }
        return textReply('TTY_EDIT_DONE');
    });
    const outcome = await runTtyCli([
        '--provider', 'openai', '--model', 'gpt-test', '--base-url', server.baseUrl, '--root', root, 'edit it',
    ], 'y', {OPENAI_API_KEY: API_KEY});

    assert.ok(readSnapshot, 'the read result fed back to the model carries a snapshot id');
    assert.equal(outcome.code, 0, outcome.stderr);
    assert.equal(readFileSync(join(root, 'note.txt'), 'utf8'), 'after\n');
    assert.equal(approvalPrompts(outcome.stdout), 1, 'only the EditSafe call may ask for approval');
    const terminal = outcome.stdout + outcome.stderr;
    assert.match(terminal, /Approval required — EditSafe/);
    assert.match(outcome.stdout, /\x1b\[1;33mApproval required — EditSafe\x1b\[0m/,
        'EditSafe approval title is styled');
    assert.ok(terminal.includes('file_path: note.txt'), 'the approval prompt shows the EditSafe file_path');
    assert.match(outcome.stdout, /TTY_EDIT_DONE/);
    assert.equal(server.requests.length, 3);
    const toolMessages = server.requests[2].body.messages.filter(message => message.role === 'tool');
    assert.equal(toolMessages.length, 2);
    const editResult = toolMessages.find(message => message.tool_call_id === 'call_edit');
    assert.doesNotMatch(editResult.content, /denied/i);
});

test('non-TTY stdout carries only the answer: no ANSI, header or spinner', {timeout: 20000}, async t => {
    const root = workSpace(t);
    writeFileSync(join(root, 'note.txt'), 'plain-file\n');
    const server = await startFakeServer(t, (request, index) => index === 0
        ? toolReply([{id: 'call_read', name: 'read', arguments: {file_path: 'note.txt'}}])
        : textReply('PLAIN_ANSWER'));
    const outcome = await runCli([
        '--provider', 'openai', '--model', 'gpt-test', '--base-url', server.baseUrl, '--root', root,
        'read the note',
    ], {env: {OPENAI_API_KEY: API_KEY}});

    assert.equal(outcome.code, 0, outcome.stderr);
    assert.equal(outcome.stdout, 'PLAIN_ANSWER\n', 'piped stdout carries only the assistant answer');
    assert.equal(/\x1b/.test(outcome.stdout + outcome.stderr), false, 'no ANSI escapes without a TTY');
    assert.equal(outcome.stderr.includes('omc-harness'), false, 'no TUI header without a TTY');
    assert.equal((outcome.stdout + outcome.stderr).includes('thinking ·'), false, 'no spinner text without a TTY');
    assert.equal((outcome.stdout + outcome.stderr).includes('⠋'), false);
    assert.equal((outcome.stdout + outcome.stderr).includes('❯ You'), false, 'no styled user block');
    assert.equal((outcome.stdout + outcome.stderr).includes('◆ Assistant'), false, 'no assistant header');
    assert.match(outcome.stderr, /→ read/);
    assert.match(outcome.stderr, /Session log: /);
});

test('TTY one-shot prints the header, colored lines and a cleared stderr spinner', {timeout: 20000}, async t => {
    const root = workSpace(t);
    const server = await startFakeServer(t, (request, index) => index === 0
        ? toolReply([{id: 'call_missing', name: 'read', arguments: {file_path: 'missing.txt'}}])
        : textReply('TTY_ANSWER'));
    const outcome = await runTty([
        '--provider', 'openai', '--model', 'gpt-test', '--base-url', server.baseUrl, '--root', root,
        'read the missing note',
    ], {env: {OPENAI_API_KEY: API_KEY}});

    assert.equal(outcome.code, 0, outcome.stderr);
    const {stdout, stderr} = outcome;
    const logPath = sessionFiles(root)[0].path;
    const plainOut = stripAnsi(stdout);
    assert.match(plainOut, /^◆ omc-harness · openai\/gpt-test · approvals ask\n/);
    assert.ok(plainOut.includes(`root ${root} · log ${logPath}`), 'header names the root and session log path');
    assert.match(stdout, /\x1b\[36;1m◆ omc-harness\x1b\[0m/);
    assert.match(stdout, /\x1b\[1;36m❯ You\x1b\[0m\n\x1b\[36m┃\x1b\[0m read the missing note\n/);
    assert.match(stdout, /\x1b\[1;32m◆ Assistant\x1b\[0m \x1b\[2m· gpt-test\x1b\[0m\nTTY_ANSWER\n$/);

    assert.match(stderr, /  \x1b\[2;36m→ read /);
    assert.match(stderr, /  \x1b\[31m✗ read: /);
    assert.match(stderr, /thinking · round 1\/32 · \d+\.\ds/);
    assert.match(stderr, /thinking · round 2\/32 · \d+\.\ds/);
    assert.ok(stderr.lastIndexOf('\r\x1b[2K') > stderr.lastIndexOf('thinking ·'),
        'the spinner line is cleared after completion');
    assert.equal(stdout.includes('thinking ·'), false, 'spinner never goes to stdout');
    assert.equal(stdout.includes('⠋'), false);
});

test('NO_COLOR=1 on a TTY keeps the header plain, emits zero ANSI and no spinner', {timeout: 20000}, async t => {
    const root = workSpace(t);
    const server = await startFakeServer(t, () => textReply('NOCOLOR_OK'));
    const outcome = await runTty([
        '--provider', 'openai', '--model', 'gpt-test', '--base-url', server.baseUrl, '--root', root, 'hi',
    ], {env: {OPENAI_API_KEY: API_KEY, NO_COLOR: '1'}});

    assert.equal(outcome.code, 0, outcome.stderr);
    const combined = outcome.stdout + outcome.stderr;
    assert.equal(/\x1b/.test(combined), false, 'NO_COLOR must suppress every ANSI escape');
    const plain = stripAnsi(outcome.stdout);
    assert.match(plain, /^◆ omc-harness · openai\/gpt-test · approvals ask\n/);
    const logPath = sessionFiles(root)[0].path;
    assert.ok(plain.includes(`root ${root} · log ${logPath}`), 'header is plain text with root and session log');
    assert.match(plain, /\n❯ You\n┃ hi\n/);
    assert.match(plain, /\n◆ Assistant · gpt-test\nNOCOLOR_OK\n/);
    assert.equal(combined.includes('thinking ·'), false, 'NO_COLOR disables the spinner');
    assert.equal(combined.includes('⠋'), false);
});

test('non-TTY piped slash commands all respond and exit without hanging', {timeout: 15000}, async t => {
    const root = workSpace(t);
    const outcome = await runCli([
        '--provider', 'openai', '--model', 'gpt-test', '--root', root,
    ], {
        env: {OPENAI_API_KEY: API_KEY, OPENAI_BASE_URL: 'http://127.0.0.1:1'},
        input: '/help\n/status\n/bogus\n/clear\n/exit\n',
    });

    assert.equal(outcome.timedOut, false, 'piped slash commands must not hang');
    assert.equal(outcome.code, 0, outcome.stderr);
    const {stdout, stderr} = outcome;
    assert.equal(/\x1b/.test(stdout + stderr), false, 'piped output stays plain');
    assert.match(stdout, /Commands\n/);
    for (const command of ['/help', '/status', '/clear', '/exit']) {
        assert.ok(stdout.includes(command), `help lists ${command}`);
    }
    for (const label of ['provider:', 'model:', 'root:', 'session:', 'max rounds:', 'approval:', 'messages:']) {
        assert.ok(stdout.includes(label), `/status prints ${label}`);
    }
    assert.match(stdout, /Unknown command: \/bogus\. Type \/help for commands\./);
    assert.match(stdout, /Context cleared \(in-memory messages only; session log kept\)\./);
    assert.match(stderr, /oh-my-comate harness\. Type a request/);
    assert.match(stderr, /Session log: /);
});

test('TTY REPL slash commands: /clear drops in-memory messages but keeps the session log', {timeout: 20000}, async t => {
    const root = workSpace(t);
    const script = 'first task\n/status\n/bogus\n/help\n/clear\n/status\nsecond task\n/exit\n';
    const server = await startFakeServer(t, (request, index) => textReply(index === 0 ? 'FIRST_REPLY' : 'SECOND_REPLY'));
    const outcome = await runTty([
        '--provider', 'openai', '--model', 'gpt-test', '--base-url', server.baseUrl, '--root', root,
    ], {env: {OPENAI_API_KEY: API_KEY}, script});

    assert.equal(outcome.code, 0, outcome.stderr);
    const plain = stripAnsi(outcome.stdout);
    assert.match(plain, /Commands\n/);
    for (const command of ['/help', '/status', '/clear', '/exit']) {
        assert.ok(plain.includes(command), `help lists ${command}`);
    }
    for (const label of ['provider:', 'model:', 'root:', 'session:', 'max rounds:', 'approval:', 'messages:']) {
        assert.ok(plain.includes(label), `/status prints ${label}`);
    }
    assert.match(plain, /provider:\s+openai/);
    assert.match(plain, /model:\s+gpt-test/);
    assert.match(plain, new RegExp(`root:\\s+${root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    assert.match(plain, /approval:\s+ask/);
    assert.match(plain, /messages:\s+2/, 'status after the first task counts user + assistant messages');
    assert.match(plain, /messages:\s+0/, 'status after /clear shows an empty in-memory history');
    assert.match(plain, /Unknown command: \/bogus\. Type \/help for commands\./);
    assert.match(plain, /Context cleared \(in-memory messages only; session log kept\)\./);
    assert.match(plain, /FIRST_REPLY/);
    assert.match(plain, /SECOND_REPLY/);
    assert.match(outcome.stdout, /\x1b\[1;36mYou ›\x1b\[0m /);
    assert.match(outcome.stdout, /\x1b\[1;36m❯ You\x1b\[0m\n\x1b\[36m┃\x1b\[0m first task\n/);
    assert.match(outcome.stdout, /\x1b\[1;32m◆ Assistant\x1b\[0m \x1b\[2m· gpt-test\x1b\[0m\nFIRST_REPLY\n/);
    assert.match(outcome.stdout, /\x1b\[1;32m◆ Assistant\x1b\[0m \x1b\[2m· gpt-test\x1b\[0m\nSECOND_REPLY\n/);

    assert.equal(server.requests.length, 2);
    const second = server.requests[1].body.messages;
    assert.equal(second.at(-1).content, 'second task');
    assert.equal(second.some(message => JSON.stringify(message).includes('first task')), false,
        '/clear must remove the earlier conversation from the next model request');
    assert.deepEqual(second.filter(message => message.role === 'user').map(message => message.content), ['second task']);

    const files = sessionFiles(root);
    assert.equal(files.length, 1);
    assert.deepEqual(files[0].entries.map(entry => entry.type), ['user', 'assistant', 'user', 'assistant']);
    assert.equal(files[0].entries[0].content, 'first task', '/clear keeps earlier session log entries');
    assert.equal(files[0].entries[2].content, 'second task');
});

test('TTY SIGINT during a run exits 130 after clearing the spinner', {timeout: 15000}, async t => {
    const root = workSpace(t);
    const server = await startFakeServer(t, () => ({hang: true}));
    const proc = startTty(t, [
        '--provider', 'openai', '--model', 'gpt-test', '--base-url', server.baseUrl, '--root', root, 'slow',
    ], {env: {OPENAI_API_KEY: API_KEY}});
    await proc.waitFor(({stderr}) => stderr.includes('thinking · round 1/32'), 'the spinner to appear');
    proc.child.kill('SIGINT');
    const {code, signal} = await proc.waitForExit();
    assert.equal(signal, null);
    assert.equal(code, 130);
    const {stdout, stderr} = proc.output;
    assert.match(stderr, /\x1b\[33m\(aborted\)\x1b\[0m/);
    const lastThinking = stderr.lastIndexOf('thinking ·');
    assert.ok(lastThinking >= 0);
    assert.ok(stderr.lastIndexOf('\r\x1b[2K') > lastThinking, 'spinner is cleared when the run aborts');
    assert.equal(stdout.includes('thinking ·'), false);
});

test('TTY --max-rounds exits 2 and clears the spinner', {timeout: 20000}, async t => {
    const root = workSpace(t);
    writeFileSync(join(root, 'note.txt'), 'loop\n');
    const server = await startFakeServer(t, () => toolReply([
        {id: 'call_loop', name: 'read', arguments: {file_path: 'note.txt'}},
    ]));
    const outcome = await runTty([
        '--provider', 'openai', '--model', 'gpt-test', '--base-url', server.baseUrl, '--root', root,
        '--max-rounds', '2', 'keep reading',
    ], {env: {OPENAI_API_KEY: API_KEY}});

    assert.equal(outcome.code, 2);
    assert.equal(server.requests.length, 2);
    assert.match(stripAnsi(outcome.stderr), /Stopped after 2 rounds \(max_rounds\)/);
    assert.match(outcome.stderr, /thinking · round 1\/2 · \d+\.\ds/);
    assert.match(outcome.stderr, /thinking · round 2\/2 · \d+\.\ds/);
    assert.ok(outcome.stderr.lastIndexOf('\r\x1b[2K') > outcome.stderr.lastIndexOf('thinking ·'));
    assert.equal(outcome.stdout.includes('thinking ·'), false);
});

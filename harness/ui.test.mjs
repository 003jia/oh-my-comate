import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createUI, displayWidth, formatApproval, formatToolCall} from './ui.mjs';

/** Minimal in-memory writable stream with an optional isTTY flag. */
function memoryStream({isTTY = false, columns} = {}) {
    const chunks = [];
    return {
        isTTY,
        ...(columns === undefined ? {} : {columns}),
        write(chunk) {
            chunks.push(String(chunk));
            return true;
        },
        get text() {
            return chunks.join('');
        },
        clear() {
            chunks.length = 0;
        },
    };
}

const stripAnsi = text => text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
const ANSI_COLOR = /\x1b\[[0-9;]*m/;

async function waitFor(predicate, label, timeoutMs = 2000) {
    const started = Date.now();
    while (!predicate()) {
        if (Date.now() - started > timeoutMs) {
            throw new Error(`Timed out waiting for ${label}`);
        }
        await new Promise(resolve => setTimeout(resolve, 10));
    }
}

const headerInfo = {
    provider: 'openai',
    model: 'gpt-test',
    root: '/tmp/work space',
    approvalMode: 'ask',
    sessionPath: '/tmp/work space/.harness/sessions/s.jsonl',
};

test('non-TTY renderer keeps every stream plain and skips TUI chrome', () => {
    const stdout = memoryStream();
    const stderr = memoryStream();
    const ui = createUI({stdout, stderr, env: {}});
    assert.equal(ui.tty, false);
    assert.equal(ui.color, false);
    assert.equal(ui.spinnerEnabled, false);

    assert.equal(ui.header(headerInfo), false, 'header is a no-op without a TTY');
    assert.equal(ui.prompt(), '> ', 'non-TTY prompt stays plain "> "');
    assert.equal(ui.prompt({leadingNewline: true}), '> ', 'non-TTY prompt adds no leading blank line');
    ui.hint('hint text');
    ui.userMessage('hello user');
    assert.equal(stdout.text, '', 'no user echo line on a non-TTY');

    ui.assistantText('answer');
    assert.equal(stdout.text, 'answer\n', 'assistant text is raw and unbranded');

    ui.toolUse({name: 'read', input: {file_path: 'a.txt'}}, '/tmp/work space');
    ui.toolError('read', 'tool failed');
    ui.error('provider failed');
    ui.aborted();
    ui.maxRounds(2, 'provider=openai, model=gpt-test');
    ui.notice('notice text');
    ui.warning('warning text');
    ui.slashHelp([{command: '/help', description: 'Show help'}]);
    ui.slashStatus([['provider', 'openai'], ['model', 'gpt-test']]);
    const prompt = ui.approval({name: 'BashEnhanced', input: {command: 'echo hi'}}, '/tmp/work space');
    assert.equal(prompt, 'Approve? [y/N] ', 'approval question stays plain');
    ui.approvalCancelled();
    ui.startThinking({round: 1, maxRounds: 4});
    ui.stopThinking();
    ui.cleanup();

    assert.equal(/\x1b/.test(stdout.text + stderr.text), false, 'non-TTY output must contain no ANSI escapes');
    assert.equal((stdout.text + stderr.text).includes('thinking'), false, 'no spinner without a TTY');
    assert.equal(stdout.text.includes('omc-harness'), false, 'no header without a TTY');

    assert.match(stdout.text, /^answer\n/);
    assert.match(stdout.text, /Approval required — BashEnhanced\n/);
    assert.match(stdout.text, /  command: \$ echo hi\n/);
    assert.match(stdout.text, /Commands\n/);
    assert.match(stdout.text, /provider:\s+openai/);
    assert.match(stdout.text, /notice text\n/);
    assert.match(stdout.text, /warning text\n/);

    assert.match(stderr.text, /^hint text\n/);
    assert.match(stderr.text, /→ read \{"file_path":"a\.txt"\}\n/);
    assert.match(stderr.text, /✗ read: tool failed\n/);
    assert.match(stderr.text, /Error: provider failed\n/);
    assert.match(stderr.text, /\(aborted\)\n/);
    assert.match(stderr.text, /Stopped after 2 rounds \(max_rounds\) \[provider=openai, model=gpt-test\]\.\n/);
});

test('TTY header prints brand, provider/model, approval mode, root and session log path with color', () => {
    const stdout = memoryStream({isTTY: true});
    const stderr = memoryStream();
    const ui = createUI({stdout, stderr, env: {}});
    assert.equal(ui.tty, true);
    assert.equal(ui.color, true);
    assert.equal(ui.spinnerEnabled, true);

    assert.equal(ui.header(headerInfo), true);
    const lines = stdout.text.split('\n');
    assert.equal(lines.length, 3, 'header is two lines plus the trailing newline');
    assert.match(lines[0], /◆ omc-harness/);
    assert.match(stripAnsi(lines[0]), /openai\/gpt-test/);
    assert.match(stripAnsi(lines[0]), /approvals ask/);
    assert.match(stripAnsi(lines[1]), /root \/tmp\/work space/);
    assert.match(stripAnsi(lines[1]), /log \/tmp\/work space\/\.harness\/sessions\/s\.jsonl/);
    assert.match(stdout.text, ANSI_COLOR);
    assert.equal(stderr.text, '');

    stdout.clear();
    ui.header({...headerInfo, approvalMode: 'auto --yes'});
    assert.match(stdout.text, /\x1b\[33mauto --yes\x1b\[0m/);
    stdout.clear();
    ui.header({...headerInfo, approvalMode: 'non-TTY auto-deny'});
    assert.match(stdout.text, /\x1b\[31mnon-TTY auto-deny\x1b\[0m/);
});

test('TTY transcript distinguishes user messages, assistant replies, tool calls and slash output', () => {
    const stdout = memoryStream({isTTY: true, columns: 40});
    const stderr = memoryStream();
    const ui = createUI({stdout, stderr, env: {}, model: 'gpt-test'});

    assert.equal(ui.prompt(), '\x1b[1;36mYou ›\x1b[0m ');
    assert.equal(ui.prompt({leadingNewline: true}), '\n\x1b[1;36mYou ›\x1b[0m ');

    ui.userMessage('hello world');
    assert.equal(stdout.text, '\n\x1b[1;36m❯ You\x1b[0m\n\x1b[36m┃\x1b[0m hello world\n');

    stdout.clear();
    ui.userMessage('line one\nline two');
    assert.equal(
        stdout.text,
        '\n\x1b[1;36m❯ You\x1b[0m\n\x1b[36m┃\x1b[0m line one\n\x1b[36m┃\x1b[0m line two\n',
    );

    stdout.clear();
    ui.userMessage('rewritten', {replacePrevious: true});
    assert.ok(stdout.text.startsWith('\x1b[1A\r\x1b[2K'), 'replacement clears the echoed terminal line first');
    assert.equal(stdout.text, '\x1b[1A\r\x1b[2K\x1b[1;36m❯ You\x1b[0m\n\x1b[36m┃\x1b[0m rewritten\n');

    stdout.clear();
    // 25 CJK chars = 50 cols + 6 cols prompt = 56 cols -> 2 wrapped rows at width 40.
    const longCjk = '中'.repeat(25);
    ui.userMessage(longCjk, {replacePrevious: true, rawLine: longCjk});
    assert.ok(
        stdout.text.startsWith('\x1b[1A\r\x1b[2K\x1b[1A\r\x1b[2K'),
        'wrapped CJK input clears every echoed terminal row',
    );

    stdout.clear();
    ui.assistantText('plain answer\n');
    assert.equal(
        stdout.text,
        '\n\x1b[1;32m◆ Assistant\x1b[0m \x1b[2m· gpt-test\x1b[0m\nplain answer\n',
        'assistant turn gets a distinct green header while the body stays uncolored',
    );
    // Consecutive assistant text blocks in the same turn share one header.
    stdout.clear();
    ui.assistantText('second paragraph');
    assert.equal(stdout.text, 'second paragraph\n');

    ui.toolUse({name: 'BashEnhanced', input: {command: 'ls'}}, '/ws');
    assert.equal(stderr.text, '\n  \x1b[2;36m→ $ ls  (in /ws)\x1b[0m\n');
    // Consecutive tool calls stay grouped without an extra blank line.
    stderr.clear();
    ui.toolUse({name: 'read', input: {file_path: 'a.txt'}}, '/ws');
    assert.equal(stderr.text, '  \x1b[2;36m→ read {"file_path":"a.txt"}\x1b[0m\n');
    ui.toolError('read', 'missing');
    assert.match(stderr.text, /  \x1b\[31m✗ read: missing\x1b\[0m\n/);

    // After tool calls, a new assistant text block prints the assistant header again.
    stdout.clear();
    ui.assistantText('after tool');
    assert.equal(stdout.text, '\n\x1b[1;32m◆ Assistant\x1b[0m \x1b[2m· gpt-test\x1b[0m\nafter tool\n');

    stderr.clear();
    ui.error('boom [provider=openai]');
    assert.match(stderr.text, /\x1b\[31mError: boom \[provider=openai\]\x1b\[0m\n/);
    ui.aborted();
    assert.match(stderr.text, /\x1b\[33m\(aborted\)\x1b\[0m\n/);
    ui.maxRounds(3, 'provider=openai, model=m');
    assert.match(stderr.text, /\x1b\[33mStopped after 3 rounds \(max_rounds\) \[provider=openai, model=m\]\.\x1b\[0m\n/);
    ui.hint('a hint');
    assert.match(stderr.text, /\x1b\[2ma hint\x1b\[0m\n/);

    stdout.clear();
    ui.notice('saved');
    assert.match(stdout.text, /\x1b\[2msaved\x1b\[0m\n/);
    stdout.clear();
    ui.warning('careful');
    assert.match(stdout.text, /\x1b\[33mcareful\x1b\[0m\n/);
    stdout.clear();
    ui.slashHelp([
        {command: '/help', description: 'Show help'},
        {command: '/status', description: 'Show status'},
    ]);
    assert.match(stdout.text, /\x1b\[1mCommands\x1b\[0m\n/);
    assert.match(stripAnsi(stdout.text), /\/help\s+Show help/);
    assert.match(stripAnsi(stdout.text), /\/status\s+Show status/);
    assert.match(stdout.text, ANSI_COLOR);

    stdout.clear();
    ui.slashStatus([['provider', 'openai'], ['max rounds', '32']]);
    assert.match(stripAnsi(stdout.text), /provider:\s+openai/);
    assert.match(stripAnsi(stdout.text), /max rounds:\s+32/);
    assert.match(stdout.text, ANSI_COLOR);
});

test('assistant header omits model suffix when no model was configured', () => {
    const stdout = memoryStream({isTTY: true});
    const ui = createUI({stdout, stderr: memoryStream(), env: {}});
    ui.assistantText('hello');
    assert.equal(stdout.text, '\n\x1b[1;32m◆ Assistant\x1b[0m\nhello\n');
});

test('displayWidth handles ASCII, ANSI escapes, CJK wide chars and emoji', () => {
    assert.equal(displayWidth('You › '), 6);
    assert.equal(displayWidth('\x1b[1;36mYou ›\x1b[0m '), 6);
    assert.equal(displayWidth('中文测试'), 8);
    assert.equal(displayWidth('hi 世界'), 7);
    assert.equal(displayWidth('🚀'), 2);
});

test('NO_COLOR disables ANSI color and the spinner while keeping the plain header', () => {
    const stdout = memoryStream({isTTY: true});
    const stderr = memoryStream();
    const ui = createUI({stdout, stderr, env: {NO_COLOR: '1'}});
    assert.equal(ui.tty, true);
    assert.equal(ui.color, false);
    assert.equal(ui.spinnerEnabled, false);

    assert.equal(ui.header(headerInfo), true);
    assert.equal(ui.prompt(), 'You › ');
    assert.equal(ui.prompt({leadingNewline: true}), '\nYou › ');
    ui.hint('hint');
    ui.userMessage('hi');
    ui.userMessage('echoed-in-repl', {replacePrevious: true});
    ui.assistantText('answer');
    ui.toolUse({name: 'read', input: {file_path: 'a.txt'}}, '/tmp/work space');
    ui.toolError('read', 'boom');
    ui.error('fail');
    ui.aborted();
    ui.maxRounds(1, 'provider=openai, model=gpt-test');
    ui.notice('note');
    ui.warning('warn');
    ui.slashHelp([{command: '/help', description: 'desc'}]);
    ui.slashStatus([['provider', 'openai']]);
    const prompt = ui.approval({name: 'BashEnhanced', input: {command: 'ls'}}, '/tmp/work space');
    assert.equal(prompt, 'Approve? [y/N] ');
    ui.approvalCancelled();
    ui.startThinking({round: 1, maxRounds: 2});
    ui.stopThinking();
    ui.cleanup();

    assert.equal(stdout.text.includes('\x1b'), false, 'NO_COLOR must suppress every ANSI escape on stdout');
    assert.equal(stderr.text.includes('\x1b'), false, 'NO_COLOR must suppress every ANSI escape on stderr');
    assert.equal((stdout.text + stderr.text).includes('thinking'), false, 'NO_COLOR disables the spinner');
    assert.match(stdout.text, /^◆ omc-harness · openai\/gpt-test · approvals ask\n/);
    assert.match(stdout.text, /^root \/tmp\/work space · log \/tmp\/work space\/\.harness\/sessions\/s\.jsonl\n/m);
    assert.match(stdout.text, /\n❯ You\n┃ hi\n/);
    assert.match(stdout.text, /\n◆ Assistant · gpt-test\nanswer\n/);
    assert.match(stdout.text, /  command: \$ ls\n/);
    assert.match(stderr.text, /^hint\n/);
    assert.match(stderr.text, /  → read \{"file_path":"a\.txt"\}\n/);
});

test('an empty NO_COLOR value counts as unset', () => {
    const stdout = memoryStream({isTTY: true});
    const ui = createUI({stdout, stderr: memoryStream(), env: {NO_COLOR: ''}});
    assert.equal(ui.color, true);
    assert.equal(ui.spinnerEnabled, true);
});

test('spinner shows round and elapsed seconds on stderr, animates, and is cleared on stop', async () => {
    const stdout = memoryStream({isTTY: true});
    const stderr = memoryStream();
    const ui = createUI({stdout, stderr, env: {}});

    ui.startThinking({round: 2, maxRounds: 5});
    assert.equal(stdout.text, '', 'spinner never touches stdout');
    assert.match(stderr.text, /^\r\x1b\[2K/);
    assert.match(stderr.text, /thinking · round 2\/5 · \d+\.\ds/);
    assert.match(stderr.text, ANSI_COLOR, 'spinner is colored on a TTY');
    assert.match(stderr.text, /⠋/);

    await waitFor(() => /[⠙⠹⠸⠼⠴⠦⠧⠇⠏]/.test(stderr.text), 'the spinner to advance to another frame');

    ui.stopThinking();
    assert.ok(stderr.text.endsWith('\r\x1b[2K'), 'stopping clears the status line');
    const afterStop = stderr.text;
    ui.stopThinking();
    assert.equal(stderr.text, afterStop, 'stopThinking is idempotent');

    ui.startThinking({round: 1, maxRounds: 3});
    ui.startThinking({round: 3, maxRounds: 3});
    assert.match(stripAnsi(stderr.text.slice(afterStop.length)), /thinking · round 3\/3 · /,
        'restarting replaces the previous status');

    ui.cleanup();
    assert.ok(stderr.text.endsWith('\r\x1b[2K'), 'cleanup clears an active spinner');
    const final = stderr.text;
    ui.cleanup();
    assert.equal(stderr.text, final, 'cleanup is idempotent');
});

test('formatApproval renders tool-specific details and warnings', () => {
    assert.deepEqual(formatApproval({
        name: 'EditSafe',
        input: {file_path: 'a.txt', old_string: 'x', new_string: 'y'},
    }, '/ws'), {
        lines: [
            'file_path: a.txt',
            'replace_all: no',
            'old_string → new_string: "x" → "y"',
        ],
        warning: null,
    });
    assert.deepEqual(formatApproval({
        name: 'EditSafe',
        input: {file_path: 'a.txt', snapshot: 's', replace_all: true},
    }, '/ws').lines[1], 'replace_all: yes (all occurrences)');

    assert.deepEqual(formatApproval({
        name: 'BashEnhanced',
        input: {command: 'ls -la'},
    }, '/ws'), {
        lines: [
            'command: $ ls -la',
            'working_directory: . (resolved from /ws)',
            'background: no',
            'timeout: default 600000 ms',
        ],
        warning: 'WARNING: BashEnhanced runs with your user privileges and is NOT sandboxed.',
    });
    assert.deepEqual(formatApproval({
        name: 'BashEnhanced',
        input: {command: 'sleep 5', working_directory: 'sub', run_in_background: true, timeout_ms: 5000},
    }, '/ws').lines, [
        'command: $ sleep 5',
        'working_directory: sub (resolved from /ws)',
        'background: yes [run_in_background]',
        'timeout: 5000 ms',
    ]);

    assert.deepEqual(formatApproval({name: 'StopTask', input: {task_id: 't1'}}, '/ws'), {
        lines: ['task_id: t1'],
        warning: 'WARNING: this stops the background task if it is still running.',
    });
    const unknown = formatApproval({name: 'Mystery', input: {a: 1}}, '/ws');
    assert.deepEqual(unknown.lines, ['input: "{\\"a\\":1}"']);
    assert.match(unknown.warning, /WARNING/);
});

test('formatToolCall summarizes every built-in tool', () => {
    assert.equal(formatToolCall({name: 'BashEnhanced', input: {command: 'ls'}}, '/ws'), '$ ls  (in /ws)');
    assert.equal(formatToolCall({name: 'BashEnhanced', input: {command: 'ls', working_directory: 'sub'}}, '/ws'),
        '$ ls  (in sub)');
    assert.equal(formatToolCall({name: 'EditSafe', input: {file_path: 'a.txt'}}, '/ws'), 'edit a.txt');
    assert.equal(formatToolCall({name: 'EditSafe', input: {file_path: 'a.txt', replace_all: true}}, '/ws'),
        'edit a.txt (replace_all)');
    assert.equal(formatToolCall({name: 'WaitTask', input: {task_id: 't1'}}, '/ws'), 'WaitTask t1');
    assert.equal(formatToolCall({name: 'StopTask', input: {task_id: 't1'}}, '/ws'), 'StopTask t1');
    assert.equal(formatToolCall({name: 'read', input: {file_path: 'a.txt'}}, '/ws'), 'read {"file_path":"a.txt"}');
});

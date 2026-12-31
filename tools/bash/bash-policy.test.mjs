/** @file Unit tests for Bash guards, timeout parsing and wait_task helpers. */
import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {
    DEFAULT_WAIT_TIMEOUT_MS,
    MAX_WAIT_TIMEOUT_MS,
    findLeadingSleep,
    formatWaitTaskResult,
    parseCommandTimeoutMs,
    parseWaitTaskArguments,
    readOutputTail,
    sleepGuardMessage,
} from './bash-policy.js';

test('findLeadingSleep rejects fixed sleep prefixes only', () => {
    for (const command of ['sleep 45s; npm test', '  sleep 10 && echo ok', 'sleep 2\necho next', 'sleep 5']) {
        assert.ok(findLeadingSleep(command), command);
    }
    for (const command of ['for i in $(seq 1 30); do sleep 1; done', 'sleepy 5; echo x', 'echo sleep 10', 'npm test']) {
        assert.equal(findLeadingSleep(command), undefined, command);
    }
    const message = sleepGuardMessage(findLeadingSleep('sleep 45s; npm test'));
    assert.match(message, /fixed sleep/);
    assert.match(message, /WaitTask/);
    assert.match(message, /readiness loop/);
});

test('timeout parameters require positive safe integers', () => {
    assert.equal(parseCommandTimeoutMs(undefined), undefined);
    assert.equal(parseCommandTimeoutMs(1500), 1500);
    assert.equal(parseCommandTimeoutMs('250'), 250);
    for (const value of [0, -1, 1.5, 'abc', Number.MAX_SAFE_INTEGER + 1]) {
        assert.throws(() => parseCommandTimeoutMs(value), /positive integer/);
    }
});

test('wait_task arguments default to 30s and stay bounded', () => {
    assert.deepEqual(parseWaitTaskArguments({task_id: 'abc'}), {taskId: 'abc', timeoutMs: DEFAULT_WAIT_TIMEOUT_MS});
    assert.deepEqual(parseWaitTaskArguments({task_id: 'abc', timeout_ms: 1000}), {taskId: 'abc', timeoutMs: 1000});
    assert.throws(() => parseWaitTaskArguments({}), /task_id/);
    assert.throws(() => parseWaitTaskArguments({task_id: ''}), /task_id/);
    assert.throws(() => parseWaitTaskArguments({task_id: 'abc', timeout_ms: 0}), /positive integer/);
    assert.throws(() => parseWaitTaskArguments({
        task_id: 'abc',
        timeout_ms: MAX_WAIT_TIMEOUT_MS + 1,
    }), /at most/);
});

test('formatWaitTaskResult separates running, completed, failed and timed-out tasks', () => {
    const running = formatWaitTaskResult({
        taskId: 't1',
        description: 'build',
        state: 'running',
        stillRunning: true,
        waitTimeoutMs: 100,
        waitedMs: 100,
        outputPath: '/tmp/t1.log',
    });
    assert.match(running.text, /still running/);
    assert.equal(running.details.stillRunning, true);

    const completed = formatWaitTaskResult({taskId: 't2', state: 'completed', exitCode: 0, waitedMs: 10});
    assert.match(completed.text, /completed with exit code 0/);

    const failed = formatWaitTaskResult({taskId: 't3', state: 'failed', exitCode: 2, waitedMs: 10});
    assert.match(failed.text, /failed with exit code 2/);

    const timedOut = formatWaitTaskResult({taskId: 't4', state: 'failed', timedOut: true, timeoutMs: 50, waitedMs: 50});
    assert.match(timedOut.text, /timed out after 50ms/);
    assert.equal(timedOut.details.timedOut, true);
});

test('readOutputTail strips artifact headers and keeps bounded tails', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'omc-bash-tail-'));
    try {
        const small = join(dir, 'small.log');
        await writeFile(small, 'status:     completed\ncwd: /tmp\ncommand description: echo hi\nstarted_at: 2026-01-01 00:00:00\n---\nhello\n---\nexit_code: 0\n');
        const smallTail = await readOutputTail(small);
        assert.ok(!smallTail.includes('command description'));
        assert.match(smallTail, /hello/);

        const large = join(dir, 'large.log');
        await writeFile(large, 'a'.repeat(1000) + '\n' + 'b'.repeat(1000) + '\nlast-line\n');
        const largeTail = await readOutputTail(large, 64);
        assert.ok(largeTail.startsWith('...\n'));
        assert.match(largeTail, /last-line$/);

        assert.equal(await readOutputTail(join(dir, 'missing.log')), '');
    }
    finally {
        await rm(dir, {recursive: true, force: true});
    }
});

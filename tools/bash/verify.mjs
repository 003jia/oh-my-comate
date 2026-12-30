/** @file Verify Bash timeout, leading-sleep guard, wait_task and model-facing declarations. */
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {AGENT, SDK} from '../read/runtime-paths.mjs';

/** @const {string} Raw SDK module loaded from the staged runtime. */
const sdkModule = name => import(pathToFileURL(join(SDK, name)).href);

/**
 * Verify model-facing declarations, name mapping and project tool construction.
 * @param {string} dir Temporary workspace.
 * @return {Promise<void>} All assertions passed.
 */
async function verifyDeclarations(dir) {
    const [{createProjectTools}, names, {resolveComateToolDeclarations}] = await Promise.all([
        import(pathToFileURL(join(AGENT, 'dist/tools.js')).href),
        sdkModule('tools/builtin/catalog/names.js'),
        sdkModule('policy/tool-declarations.js'),
    ]);
    assert.equal(names.toComateModelToolName('wait_task', 12), 'WaitTask');
    assert.equal(names.toComateCanonicalToolName('WaitTask', 12), 'wait_task');
    const project = createProjectTools(dir, {
        stateDirectory: false,
        outputDirectory: join(dir, '.comate', 'tasks'),
        shell: '/bin/sh',
        recordCalls: false,
    });
    try {
        const waitTool = project.tools.find(tool => tool.name === 'wait_task' && tool.version === 1);
        assert.ok(waitTool, 'wait_task missing from project tools');
        assert.ok(waitTool.parameters.properties.task_id);
        assert.ok(waitTool.parameters.properties.timeout_ms);
        const runCommand = project.tools.find(tool => tool.name === 'run_command' && tool.version === 6);
        assert.ok(runCommand, 'V12 run_command missing from project tools');
        assert.ok(runCommand.parameters.properties.timeout_ms);
        assert.match(runCommand.description, /timeout_ms/);
        assert.match(runCommand.description, /fixed `sleep N;` prefix/);

        const descriptors = project.tools.map(tool => ({
            name: tool.name,
            version: tool.version,
            declarationSource: tool.declarationSource,
        }));
        const rendered = resolveComateToolDeclarations(descriptors, {agentVersion: 12, toolDeclarations: {}}, {});
        const bash = rendered.find(item => item.name === 'run_command' && item.version === 6);
        assert.ok(bash, 'V12 Bash declaration missing');
        assert.ok(bash.parameters.properties.timeout_ms);
        assert.match(bash.description, /WaitTask/);
        assert.match(bash.description, /fixed `sleep/);
        const waitRendered = rendered.find(item => item.name === 'wait_task');
        assert.ok(waitRendered, 'WaitTask declaration missing');
        assert.equal(waitRendered.modelName, 'WaitTask');
        assert.ok(waitRendered.parameters.properties.timeout_ms);
    }
    finally {
        await project.dispose();
    }
    console.log('PASS Bash timeout_ms, fixed-sleep guidance and WaitTask declaration');
}

/**
 * Exercise command execution and wait_task against real child processes.
 * @param {string} dir Temporary workspace.
 * @return {Promise<void>} All assertions passed.
 */
async function verifyCommands(dir) {
    const {createNodeComateCommandImplementations} = await sdkModule('tools/host/node/command.js');
    const commands = createNodeComateCommandImplementations({
        workspace: {rootPath: dir, rootPaths: [dir], homeDirectory: dir},
        outputDirectory: join(dir, '.comate', 'tasks'),
        foregroundPromoteTimeoutMs: 0,
        shell: '/bin/sh',
        sandboxEnabled: () => false,
    });
    try {
        let started = Date.now();
        const guarded = await commands.run_command({
            command: 'sleep 3; echo should-not-run',
            description: 'leading sleep guard',
            prefix_rule: [],
        });
        assert.equal(guarded.isError, true);
        assert.equal(guarded.details.state, 'rejected');
        assert.match(guarded.content[0].text, /fixed sleep/);
        assert.match(guarded.content[0].text, /WaitTask/);
        assert.ok(Date.now() - started < 2000, 'leading sleep was executed');

        started = Date.now();
        const timedOut = await commands.run_command({
            command: "node -e 'setTimeout(() => {}, 5000)'",
            description: 'foreground timeout',
            prefix_rule: [],
            timeout_ms: 150,
        });
        assert.equal(timedOut.isError, true);
        assert.equal(timedOut.details.state, 'failed');
        assert.equal(timedOut.details.timedOut, true);
        assert.equal(timedOut.details.timeoutMs, 150);
        assert.match(timedOut.content[0].text, /timed out after 150ms/);
        assert.ok(Date.now() - started < 3000, 'foreground timeout did not terminate the command');

        const background = await commands.run_command({
            command: "node -e 'setTimeout(() => console.log(\"bg-done\"), 150)'",
            description: 'background completion',
            prefix_rule: [],
            run_in_background: true,
        });
        assert.equal(background.isError, false);
        const backgroundId = background.details.taskId;
        assert.ok(backgroundId);
        started = Date.now();
        const waited = await commands.wait_task({task_id: backgroundId, timeout_ms: 5000});
        assert.equal(waited.isError, false);
        assert.equal(waited.details.state, 'completed');
        assert.match(waited.content[0].text, /completed with exit code 0/);
        assert.match(waited.content[0].text, /bg-done/);
        assert.ok(Date.now() - started < 4000);

        const longBackground = await commands.run_command({
            command: "node -e 'setTimeout(() => {}, 5000)'",
            description: 'background wait timeout',
            prefix_rule: [],
            run_in_background: true,
        });
        const stillRunning = await commands.wait_task({task_id: longBackground.details.taskId, timeout_ms: 150});
        assert.equal(stillRunning.isError, false);
        assert.equal(stillRunning.details.stillRunning, true);
        assert.match(stillRunning.content[0].text, /still running/);
        const stopped = await commands.stopTask(longBackground.details.taskId);
        assert.equal(stopped.success, true);

        const backgroundTimeout = await commands.run_command({
            command: "node -e 'setTimeout(() => {}, 5000)'",
            description: 'background timeout',
            prefix_rule: [],
            run_in_background: true,
            timeout_ms: 150,
        });
        const timedOutBackground = await commands.wait_task({task_id: backgroundTimeout.details.taskId, timeout_ms: 5000});
        assert.equal(timedOutBackground.isError, false);
        assert.equal(timedOutBackground.details.state, 'failed');
        assert.equal(timedOutBackground.details.timedOut, true);
        assert.match(timedOutBackground.content[0].text, /timed out after 150ms/);

        await assert.rejects(() => commands.run_command({
            command: 'echo invalid',
            description: 'invalid timeout',
            prefix_rule: [],
            timeout_ms: 0,
        }), /positive integer/);
        const missing = await commands.wait_task({task_id: 'missing-task-id'});
        assert.equal(missing.isError, true);
        assert.match(missing.content[0].text, /not found/);
    }
    finally {
        await commands.dispose();
    }
    console.log('PASS Bash sleep guard, timeout_ms, background timeout and wait_task');
}

/** @const {string} Isolated, disposable fixture. */
const DIRECTORY = await mkdtemp(join(tmpdir(), 'omc-bash-verify-'));
try {
    process.env.HOME = DIRECTORY;
    process.env.COMATE_HOME = join(DIRECTORY, '.comate');
    await verifyDeclarations(DIRECTORY);
    await verifyCommands(DIRECTORY);
}
finally {
    await rm(DIRECTORY, {recursive: true, force: true});
}

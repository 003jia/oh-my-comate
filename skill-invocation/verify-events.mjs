/** @file Exercise actual OS notifications, file hooks, sharing and isolation in a private Node process. */
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, realpath, rename, rm, unlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';

const SDK = resolve(process.argv[2]);
const ROOT = await realpath(await mkdtemp(join(tmpdir(), 'skill3-events-')));
const HOME = join(ROOT, 'home');
const WORK = join(ROOT, 'project');
const DIR = join(WORK, '.comate', 'skills');
const TARGET = join(DIR, 'probe', 'SKILL.md');
const PHASE = {phase: 'tool_continuation', sessionId: 'a'};
const load = path => import(pathToFileURL(join(SDK, path + '.js')));
const {createNodeComateSkillRegistry} = await load('tools/host/node/skill-registry');
const {ComateNodeExecutionEnv} = await load('adapters/pi/node-execution-env');
const {writeComateFile, removeComateFile} = await load('tools/builtin/files/file-system');
const original = ComateNodeExecutionEnv.prototype.listDir;
let scans = 0;

/**
 * Count only SDK discovery calls that enumerate the fixture root, leaving file operations unchanged.
 * @param {string} path Node directory.
 * @param {Array} args Options.
 * @return {Promise<Object>} Original result.
 */
ComateNodeExecutionEnv.prototype.listDir = function (path, ...args) {
    if (path === DIR) {
        scans++;
    }
    return original.call(this, path, ...args);
};

/**
 * Build synthetic skill metadata.
 * @param {string} name Test skill.
 * @param {string} value Test description.
 * @return {string} Fixture.
 */
function doc(name, value) {
    return ['---', 'name: ' + name, 'description: ' + value, '---', 'demo'].join('\n');
}

/**
 * Verify unmodified reads never rescan, a single external write is observed, and agent hooks
 * invalidate before tool continuation even when there is no polling of file timestamps.
 */
async function run() {
    await mkdir(HOME);
    await mkdir(join(DIR, 'probe'), {recursive: true});
    const empty = join(DIR, 'initially-empty', 'SKILL.md');
    await mkdir(join(DIR, 'initially-empty'));
    await writeFile(TARGET, doc('probe', 'first'));
    const plugin = join(WORK, '.comate/plugins/book/skills/plugin-check');
    await mkdir(plugin, {recursive: true});
    await writeFile(join(plugin, 'SKILL.md'), doc('plugin-check', 'plugin'));
    await delay(80);
    let trusted = true;
    const options = {homeDirectory: HOME, workspaceRoot: WORK, projectTrust: () => trusted};
    const a = createNodeComateSkillRegistry({...options, conversationId: 'a'});
    const b = createNodeComateSkillRegistry({...options, conversationId: 'b'});
    const query = async (registry, name = 'probe') => {
        const sessionId = registry === a ? 'a' : 'b';
        return (await registry.list({...PHASE, sessionId})).skills.find(row => row.name === name)?.description;
    };
    assert.equal(await query(a), 'first');
    await delay(45);
    assert.equal(await query(a), 'first');
    const start = scans;
    for (let i = 0; i < 50; i++) {
        assert.equal(await query(i % 2 ? a : b), 'first');
    }
    const repeatedScans = scans - start;
    assert.equal(repeatedScans, 0, 'Active native file watching required for this test');
    const events = [];
    for (const [expected, mutate] of [
        ['other', () => writeFile(TARGET, doc('probe', 'other'))],
        ['saved', async () => {
            await writeFile(TARGET + '.tmp', doc('probe', 'saved'));
            await rename(TARGET + '.tmp', TARGET);
        }],
    ]) {
        const time = performance.now();
        await mutate();
        while (await query(b) !== expected) {
            assert.ok(performance.now() - time < 2000, 'Missing native event');
            await delay(2);
        }
        events.push({expected, delayMs: +(performance.now() - time).toFixed(2)});
        assert.equal(await query(a), expected);
        await delay(45);
    }
    const env = new ComateNodeExecutionEnv({cwd: WORK});
    await writeComateFile(env, TARGET, doc('probe', 'agent'));
    assert.equal(await query(b), 'agent');
    await removeComateFile(env, TARGET);
    assert.equal(await query(a), undefined);
    await writeComateFile(env, TARGET, doc('probe', 'back'));
    assert.equal(await query(b), 'back');
    const firstQuery = async () => (await a.list({sessionId: 'a', phase: 'user_turn'})).skills
        .find(row => row.name === 'initially-empty')?.description;
    assert.equal(await firstQuery(), undefined);
    await writeFile(empty, doc('initially-empty', 'added'));
    assert.equal(await firstQuery(), 'added');
    await unlink(empty);
    assert.equal(await firstQuery(), undefined);
    await writeFile(empty, doc('initially-empty', 'recreated'));
    assert.equal(await firstQuery(), 'recreated');
    assert.equal(await query(b, 'plugin-check'), 'plugin');
    trusted = false;
    assert.equal(await query(a, 'plugin-check'), undefined);
    trusted = true;
    assert.equal(await query(a, 'plugin-check'), 'plugin');
    const folder = join(WORK, 'pkg', '.agents/skills/nested-demo');
    const nested = join(folder, 'SKILL.md');
    const file = join(WORK, 'pkg/example.js');
    await mkdir(folder, {recursive: true});
    await writeFile(file, 'demo');
    a.observeToolResults({sessionId: 'a', results: [{success: true, name: 'read_file', params: {file_path: file}}]});
    assert.equal(await query(a, 'nested-demo'), undefined);
    await writeFile(nested, doc('nested-demo', 'nested'));
    assert.equal(await query(a, 'nested-demo'), 'nested');
    assert.equal(await query(b, 'nested-demo'), undefined);
    await unlink(nested);
    assert.equal(await query(a, 'nested-demo'), undefined);
    console.log(JSON.stringify({repeatedQueries: 50, sessions: 2, repeatedScans, events,
        immediateSdkWriteRemoveRecreate: true, externalFirstAddAndRecreate: true,
        dynamicPluginTrust: true, sessionNestedIsolation: true}, null, 2));
}

try {
    await run();
}
finally {
    ComateNodeExecutionEnv.prototype.listDir = original;
    await rm(ROOT, {recursive: true, force: true});
}

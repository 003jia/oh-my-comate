/** @file Offline Skill discovery regression tests for two sessions, two workspaces and two homes. */
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, realpath, rename, rm, unlink, writeFile} from 'node:fs/promises';
import {dirname, join, resolve} from 'node:path';
import {performance} from 'node:perf_hooks';
import {setTimeout as sleep} from 'node:timers/promises';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';

if (process.argv.length !== 3) {
    throw new Error('Usage: node verify-watch.mjs PATH_TO_SDK_DIST');
}

/** @const {string} Directory containing the watch-enabled SDK modules. */
const MODULES = resolve(process.argv[2], 'tools/host/node');

/** @const {string} Test tree created in the OS temporary directory. */
const ROOT = await realpath(await mkdtemp(join(tmpdir(), 'omc-watch-fixture-')));

/** @const {number} Only external filesystem changes may require asynchronous event delivery. */
const DELIVERY_LIMIT_MS = 2000;

/** @const {Array} Passed checks, including poll counts for external changes. */
const CHECKS = [];

/**
 * Import a local module without starting a daemon or contacting a model.
 * @param {string} name JavaScript filename.
 * @return {Promise<Object>} Module namespace.
 */
async function loadModule(name) {
    return import(pathToFileURL(join(MODULES, name)).href);
}

/**
 * Create synthetic input including a body marker distinct from the searchable description.
 * @param {string} name Skill name.
 * @param {string} description One line of YAML.
 * @param {string} body Private fixture text.
 * @param {string} extra Additional metadata, if needed.
 * @return {string} Valid Skill document.
 */
function document(name, description, body, extra = '') {
    return `---\nname: ${name}\ndescription: ${description}\n${extra}---\n${body}\n`;
}

/**
 * Create the directories as well as the file, exercising additions under previously missing roots.
 * @param {string} file Absolute fixture path.
 * @param {string} text New document.
 * @return {Promise<void>} Write completion.
 */
async function put(file, text) {
    await mkdir(dirname(file), {recursive: true});
    await writeFile(file, text, 'utf8');
}

/**
 * Evaluate on the very first read. Never poll explicit notifications or load operations.
 * @param {string} label Check label.
 * @param {Function} action Assertions to run.
 * @return {Promise<void>} Completion.
 */
async function now(label, action) {
    try {
        await action();
        CHECKS.push({label, attempts: 1});
    }
    catch (error) {
        throw new Error('Failed immediate check: ' + label, {cause: error});
    }
}

/**
 * Allow time for the platform's change notifications while exercising the actual registry.
 * @param {string} label Check label.
 * @param {Function} predicate Async function returning success or false while waiting.
 * @return {Promise<void>} Completion within the delivery budget.
 */
async function eventually(label, predicate) {
    const start = performance.now();
    let attempts = 0;
    do {
        attempts++;
        if (await predicate()) {
            const observedMs = Math.round(performance.now() - start);
            CHECKS.push({label, attempts, observedMs});
            return;
        }
        await sleep(30);
    }
    while (performance.now() - start < DELIVERY_LIMIT_MS);
    throw new Error('Timed out waiting for list() after ' + label);
}

/**
 * Build an isolated view with a stable session and independently mutable conditions.
 * @param {Function} create SDK registry factory.
 * @param {string} homeDirectory Synthetic home.
 * @param {string} workspaceRoot Synthetic project.
 * @param {string} sessionId Isolated conversation.
 * @param {Function} readConditions Runtime conditions callback.
 * @return {Object} Test operations backed by the actual registry.
 */
function view(create, homeDirectory, workspaceRoot, sessionId, readConditions) {
    const registry = create({
        homeDirectory,
        workspaceRoot,
        workspaceRoots: [workspaceRoot],
        conversationId: sessionId,
        readConditions,
    });
    const query = {
        sessionId,
        phase: 'session_start',
        mode: 'AGENT',
        model: {id: 'offline', provider: 'offline'},
    };
    return {
        /**
         * Get current catalog descriptors by name.
         * @return {Promise<Map>} Current metadata.
         */
        async list() {
            const {skills} = await registry.list(query);
            return new Map(skills.map(skill => [skill.name, skill]));
        },

        /**
         * Resolve one Skill directly, without any preliminary list refresh.
         * @param {string} name Skill identifier.
         * @return {Promise<string>} Latest body.
         */
        async body(name) {
            const result = await registry.load({sessionId, name});
            return result.instructions.trim();
        },
    };
}

/**
 * Run the production registry against local files only.
 * @return {Promise<void>} All checks completed.
 */
async function verify() {
    const [home, otherHome, work, otherWork] = ['home A', 'home B', 'project A', 'project B'].map(x => join(ROOT, x));
    await Promise.all([home, otherHome, work, otherWork].map(dir => mkdir(dir)));
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.COMATE_HOME = join(home, '.comate');
    const {createNodeComateSkillRegistry: create} = await loadModule('skill-registry.js');
    const {notifySkillWrite} = await loadModule('skill-watch.js');
    assert.equal(typeof notifySkillWrite, 'function');
    const projectFile = join(work, '.comate/skills/project-one/SKILL.md');
    const otherFile = join(otherWork, '.comate/skills/project-one/SKILL.md');
    const personalFile = join(home, '.agents/skills/personal/SKILL.md');
    const privateFile = join(otherHome, '.agents/skills/personal/SKILL.md');
    const gatedFile = join(work, '.comate/skills/gated/SKILL.md');
    const gate = 'metadata: {enableWhen: [isZuluCli]}\n';
    await Promise.all([
        put(projectFile, document('project-one', 'origin', 'body-alpha')),
        put(otherFile, document('project-one', 'separate-project', 'body-zulu')),
        put(personalFile, document('personal', 'first-home', 'body-first')),
        put(privateFile, document('personal', 'second-home', 'body-second')),
        put(gatedFile, document('gated', 'cli-only', 'body-cli', gate)),
    ]);
    let cli = false;
    const conditions = () => ({isZuluCli: cli});
    const first = view(create, home, work, 'offline-1', conditions);
    const peer = view(create, home, work, 'offline-2', () => ({isZuluCli: false}));
    const separate = view(create, home, otherWork, 'offline-3', conditions);
    const secondHome = view(create, otherHome, work, 'offline-4', conditions);
    await now('initial scope isolation', async () => {
        for (const item of [first, peer, separate, secondHome]) {
            const rows = await item.list();
            assert.deepEqual([...rows.keys()].sort(), ['personal', 'project-one']);
            assert.equal(rows.get('project-one').description, item === separate ? 'separate-project' : 'origin');
            assert.equal(rows.get('personal').description, item === secondHome ? 'second-home' : 'first-home');
            assert.equal(JSON.stringify([...rows.values()]).includes('body-alpha'), false);
        }
    });
    await now('readConditions without a filesystem event', async () => {
        cli = true;
        assert.ok((await first.list()).has('gated'));
        assert.ok(!(await peer.list()).has('gated'));
        assert.equal(await first.body('gated'), 'body-cli');
        cli = false;
        assert.ok(!(await first.list()).has('gated'));
        await assert.rejects(first.body('gated'), /not found|unavailable|disabled/i);
    });

    // Do not flush or call load() in the external-event tests. They must converge through list() alone.
    const addition = join(work, '.agents/skills/addition/SKILL.md');
    await put(addition, document('addition', 'created', 'body-created'));
    await eventually('external creation under a new root', async () => {
        return (await first.list()).has('addition') && (await peer.list()).has('addition');
    });
    await put(addition, document('addition', 'updated', 'body-updated'));
    await eventually('external same-size edit', async () => {
        return (await peer.list()).get('addition')?.description === 'updated';
    });
    await put(addition + '.tmp', document('addition', 'renamed', 'body-renamed'));
    await rename(addition + '.tmp', addition);
    await eventually('atomic replacement', async () => {
        return (await first.list()).get('addition')?.description === 'renamed';
    });
    await unlink(addition);
    await eventually('external deletion', async () => {
        return !(await first.list()).has('addition') && !(await peer.list()).has('addition');
    });
    await put(personalFile, document('personal', 'changed-home', 'body-latest'));
    await eventually('personal edit shared across workspaces', async () => {
        return (await first.list()).get('personal')?.description === 'changed-home'
            && (await separate.list()).get('personal')?.description === 'changed-home';
    });
    assert.equal((await secondHome.list()).get('personal').description, 'second-home');
    const sidecar = join(dirname(projectFile), '.skill-meta.json');
    await put(sidecar, '{"full_name":"local-package"}');
    await eventually('sidecar creation', async () => {
        return (await first.list()).get('project-one')?.metadata.fullName === 'local-package';
    });
    const override = join(home, '.comate/skill.json');
    const disable = JSON.stringify({[dirname(projectFile)]: {disabled: true}});
    await put(override, disable);
    await eventually('external user disable', async () => {
        return !(await first.list()).has('project-one') && !(await peer.list()).has('project-one');
    });
    assert.ok((await secondHome.list()).has('project-one'));
    await unlink(override);
    await eventually('external user re-enable', async () => (await first.list()).has('project-one'));

    await now('load sees a new skill without notifying', async () => {
        await put(addition, document('addition', 'another', 'body-new'));
        assert.equal(await first.body('addition'), 'body-new');
    });
    await now('load re-reads body-only edits', async () => {
        await put(addition, document('addition', 'another', 'body-now'));
        assert.equal(await peer.body('addition'), 'body-now');
    });
    await now('load rejects a disabled document', async () => {
        await put(addition, document('addition', 'another', 'never-return', 'disabled: true\n'));
        await assert.rejects(first.body('addition'), /not found|unavailable|disabled/i);
    });
    await now('load rejects a deleted document', async () => {
        await put(addition, document('addition', 'another', 'body-again'));
        assert.equal(await peer.body('addition'), 'body-again');
        await unlink(addition);
        await assert.rejects(peer.body('addition'), /not found|unavailable|disabled|ENOENT/i);
    });
    await now('load rechecks user override immediately', async () => {
        assert.equal(await peer.body('project-one'), 'body-alpha');
        await put(override, disable);
        await assert.rejects(peer.body('project-one'), /not found|unavailable|disabled/i);
        await unlink(override);
        assert.equal(await peer.body('project-one'), 'body-alpha');
    });

    // Populate peer snapshots before the write. Notifications must be sufficient even without OS events.
    await Promise.all([first.list(), peer.list(), separate.list()]);
    await now('explicit update invalidates both same-project sessions', async () => {
        await put(projectFile, document('project-one', 'edited', 'body-beta'));
        await notifySkillWrite(projectFile);
        const [one, two] = await Promise.all([first.list(), peer.list()]);
        assert.equal(one.get('project-one')?.description, 'edited');
        assert.equal(two.get('project-one')?.description, 'edited');
        assert.equal((await separate.list()).get('project-one').description, 'separate-project');
    });
    await now('explicit addition is immediately visible', async () => {
        await put(addition, document('addition', 'instant', 'body-notified'));
        await notifySkillWrite(addition);
        assert.equal((await peer.list()).get('addition')?.description, 'instant');
        assert.ok(!(await separate.list()).has('addition'));
    });
    await now('explicit deletion is immediately visible', async () => {
        await unlink(addition);
        await notifySkillWrite(addition);
        assert.ok(!(await peer.list()).has('addition'));
        assert.ok(!(await first.list()).has('addition'));
    });
    console.log(JSON.stringify({passed: CHECKS.length, checks: CHECKS}, null, 2));
}

try {
    await verify();
}
finally {
    await rm(ROOT, {recursive: true, force: true});
}

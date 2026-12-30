/** @file Offline registry regression checks. Use absolute paths to two SDK dist directories. */
import assert from 'node:assert/strict';
import {chmod, mkdir, mkdtemp, readFile, rename, rm, stat, unlink, utimes, writeFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';
import {performance} from 'node:perf_hooks';

if (process.argv.length !== 4) {
    throw new Error('Usage: node verify-cache.mjs OLD_SDK_DIST NEW_SDK_DIST');
}

/** @const {string} Test-only directory. */
const ROOT = await mkdtemp(join(tmpdir(), 'omc-sandbox-'));

/** @const {string} Empty home. */
const HOME = join(ROOT, 'home');

/** @const {string} Synthetic workspace. */
const WORK = join(ROOT, 'demo');

/** @const {string} Input SDK. */
const OLD_SDK = resolve(process.argv[2]);

/** @const {string} Patched SDK. */
const NEW_SDK = resolve(process.argv[3]);

/**
 * Load a Node tool module from the chosen SDK.
 * @param {string} directory SDK dist path.
 * @param {string} file Module basename.
 * @return {Promise<Object>} SDK module.
 */
async function load(directory, file) {
    return import(pathToFileURL(join(directory, 'tools/host/node', file)).href);
}

/**
 * Write a synthetic skill.
 * @param {string} name Directory basename.
 * @param {string} description Input metadata.
 * @param {string} extras Optional YAML lines.
 * @return {Promise<string>} SKILL.md path.
 */
async function fixture(name, description, extras = '') {
    const dir = join(WORK, '.comate', 'skills', name);
    await mkdir(dir, {recursive: true});
    const path = join(dir, 'SKILL.md');
    const body = '字'.repeat(1850);
    await writeFile(path, `---\nname: ${name}\ndescription: ${description}\n${extras}---\n正文${body}`);
    return path;
}

/**
 * Compare production read behavior with cached registry and count raw reads on direct cache calls.
 * @return {Promise<void>} Complete checks or throw on regression.
 */
async function exercise() {
    await Promise.all([mkdir(join(HOME, '.comate'), {recursive: true}), mkdir(WORK)]);
    const source = {directory: join(WORK, '.comate/skills/a')};
    const old = await load(OLD_SDK, 'skill-registry.js');
    const current = await load(NEW_SDK, 'skill-registry.js');
    const {createSkillMetadataCache} = await load(NEW_SDK, 'skill-metadata-cache.js');
    let count = 0;
    const reader = async file => {
        count++;
        return readFile(file, 'utf8');
    };
    const cache = createSkillMetadataCache(reader);
    const path = await fixture('a', 'alpha');
    const side = join(source.directory, '.skill-meta.json');
    await writeFile(side, '{"full_name":"vendor-alpha"}');
    const config = join(HOME, '.comate/skill.json');
    let cli = false;
    const options = {
        workspaceRoot: WORK,
        homeDirectory: HOME,
        readConditions: () => ({isZuluCli: cli}),
    };
    const first = old.createNodeComateSkillRegistry(options);
    const second = current.createNodeComateSkillRegistry(options);
    const query = {sessionId: 'offline-a', phase: 'session_start'};
    const compare = async () => {
        const baseline = await first.list(query);
        const tested = await second.list(query);
        assert.deepEqual(tested, baseline);
        return tested.skills;
    };
    for (let i = 0; i < 4; i++) {
        const rows = await cache.scan([source]);
        assert.equal(rows[0].parsed.metadata.description, 'alpha');
        assert.equal(JSON.stringify(rows).includes('正文'), false);
        assert.equal(await cache.fullName(source.directory), 'vendor-alpha');
        await compare();
    }
    assert.equal(count, 2);
    await fixture('a', 'bravo');
    await writeFile(side, '{"full_name":"vendor-bravo"}');
    assert.equal((await cache.scan([source]))[0].parsed.metadata.description, 'bravo');
    assert.equal(await cache.fullName(source.directory), 'vendor-bravo');
    assert.equal(count, 4);
    await compare();
    const modified = await stat(path);
    await writeFile(path + '.tmp', (await readFile(path, 'utf8')).replace('bravo', 'delta'));
    await utimes(path + '.tmp', modified.atime, modified.mtime);
    await rename(path + '.tmp', path);
    assert.equal((await cache.scan([source]))[0].parsed.metadata.description, 'delta');
    await compare();
    await chmod(path, 0);
    assert.equal((await cache.scan([source])).length, 0);
    assert.equal((await compare()).length, 0);
    await chmod(path, 0o600);
    assert.equal((await compare()).length, 1);
    await chmod(side, 0);
    assert.equal(await cache.fullName(source.directory), '');
    await compare();
    await chmod(side, 0o600);
    assert.equal(await cache.fullName(source.directory), 'vendor-bravo');
    await unlink(side);
    assert.equal(await cache.fullName(source.directory), '');
    await compare();
    await writeFile(side, 'broken');
    await compare();
    await writeFile(side, '{"full_name":"vendor-gamma"}');
    assert.equal((await compare())[0].metadata.fullName, 'vendor-gamma');
    await writeFile(config, JSON.stringify({[source.directory]: {disabled: true}}));
    assert.equal((await compare()).length, 0);
    await unlink(config);
    await fixture('b', 'optional', 'metadata: {enableWhen: [isZuluCli]}\n');
    assert.equal((await compare()).length, 1);
    cli = true;
    assert.equal((await compare()).length, 2);
    await fixture('c', 'new');
    assert.equal((await compare()).length, 3);
    await unlink(path);
    assert.equal((await compare()).length, 2);
    await writeFile(path, 'no YAML');
    await compare();
    await fixture('a', 'live');
    await compare();
    await writeFile(path, (await readFile(path, 'utf8')).replace('正文', '最新正文'));
    assert.match((await second.load({name: 'a'})).instructions, /^最新正文/);
    const before = count;
    process.env.COMATE_SKILL_METADATA_CACHE = '0';
    await cache.scan([source]);
    await cache.scan([source]);
    assert.equal(count, before + 2);
    await compare();
    delete process.env.COMATE_SKILL_METADATA_CACHE;
    console.log('PASS hit, refresh, replacement, access, sidecar, override, conditions, add/remove, load, disable');
    for (let index = 0; index < 172; index += 10) {
        const jobs = [];
        for (let j = index; j < Math.min(index + 10, 172); j++) {
            jobs.push(fixture('fixture-' + j, 'activity-' + j));
        }
        await Promise.all(jobs);
    }
    const all = await compare();
    assert.equal(all.length, 175);
    const trials = [[], []];
    for (let i = 0; i < 24; i++) {
        for (const which of i % 2 === 0 ? [0, 1] : [1, 0]) {
            const start = performance.now();
            const registry = which === 0 ? first : second;
            const rows = await registry.list(query);
            trials[which].push(performance.now() - start);
            assert.equal(rows.skills.length, 175);
        }
    }
    const fmt = n => Number(n.toFixed(2));
    const stats = trials.map(times => {
        times.sort((a, b) => a - b);
        return {medianMs: fmt((times[12] + times[11]) / 2), p95Ms: fmt(times[22])};
    });
    console.log(JSON.stringify({skills: 175, iterations: 24, old: stats[0], cached: stats[1]}));
}

// The control group uses the old SDK. Exercise the new cache even if it is disabled in the parent shell.
delete process.env.COMATE_SKILL_METADATA_CACHE;
try {
    await exercise();
}
finally {
    await rm(ROOT, {recursive: true, force: true});
}

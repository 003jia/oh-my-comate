/** @file Real temporary files with deterministic watch delivery, independent of OS watcher support. */
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test, {beforeEach} from 'node:test';
import {createWatchedSelection, notifySkillWrite} from './skill-watch.js';

/** @const {string} Continuations rely on notifications instead of per-file timestamps. */
const PHASE = 'tool_continuation';

beforeEach(t => {
    for (const key of ['COMATE_SKILL_WATCH', 'COMATE_SKILL_METADATA_CACHE']) {
        const original = process.env[key];
        process.env[key] = '1';
        t.after(() => {
            if (original === undefined) {
                delete process.env[key];
            }
            else {
                process.env[key] = original;
            }
        });
    }
});

/**
 * Replace only watch delivery in this test process. File identity, content and access checks are real.
 * @param {Object} t Node test context.
 * @param {boolean} fail Whether registration should throw.
 * @return {Map} Watch handles by directory.
 */
function interceptWatch(t, fail = false) {
    const handles = new Map();
    const mock = t.mock.method(fs, 'watch', (path, options, callback) => {
        if (fail) {
            throw new Error('No watch descriptors available');
        }
        const handle = new EventEmitter();
        handle.on('change', callback);
        handle.close = () => {
            handles.delete(path);
            handle.emit('close');
        };
        handles.set(path, handle);
        return handle;
    });
    syncBuiltinESMExports();
    t.after(() => {
        mock.mock.restore();
        syncBuiltinESMExports();
    });
    return handles;
}

/**
 * Make a disposable project and stand in for the SDK's metadata discovery callback.
 * @param {Object} t Node test context.
 * @return {Object} Files, selection options and discovery counter.
 */
function fixture(t) {
    const root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'skill-watch-')));
    t.after(() => fs.rmSync(root, {recursive: true, force: true}));
    const workspaceRoot = join(root, 'workspace');
    const homeDirectory = join(root, 'home');
    const folder = join(workspaceRoot, '.comate', 'skills');
    const directory = join(folder, 'example');
    const file = join(directory, 'SKILL.md');
    fs.mkdirSync(directory, {recursive: true});
    fs.mkdirSync(join(homeDirectory, '.comate'), {recursive: true});
    fs.writeFileSync(file, 'first');
    const options = {homeDirectory, workspaceRoot};
    const discover = t.mock.fn((policy, track) => {
        policy?.inspect?.(directory);
        track?.([{directory}]);
        if (!fs.existsSync(file) || policy?.facts.hidden || policy?.projectTrust(workspaceRoot) === false) {
            return [];
        }
        return [{directory, description: fs.readFileSync(file, 'utf8')}];
    });
    return {options, discover, file, folder, directory};
}

test('same-workspace sessions share one scan and receive targeted write, deletion and recreation', async t => {
    interceptWatch(t);
    const {options, discover, file} = fixture(t);
    const a = createWatchedSelection({...options, conversationId: 'a'}, discover);
    const b = createWatchedSelection({...options, conversationId: 'b'}, discover);
    const initial = await Promise.all([a(PHASE), b(PHASE)]);
    assert.equal(initial[0][0].description, 'first');
    assert.deepEqual(initial[1], initial[0]);
    assert.equal(discover.mock.callCount(), 1);
    fs.writeFileSync(file, 'second');
    notifySkillWrite(file);
    assert.equal((await b(PHASE))[0].description, 'second');
    assert.deepEqual(await a(PHASE), await b(PHASE));
    assert.equal(discover.mock.callCount(), 2);
    fs.unlinkSync(file);
    notifySkillWrite(file);
    assert.deepEqual(await a(PHASE), []);
    fs.writeFileSync(file, 'third');
    notifySkillWrite(file);
    assert.equal((await b(PHASE))[0].description, 'third');
});

test('unrelated workspaces stay warm until an unscoped write', async t => {
    interceptWatch(t);
    const first = fixture(t);
    const second = fixture(t);
    const a = createWatchedSelection(first.options, first.discover);
    const b = createWatchedSelection({...second.options, homeDirectory: first.options.homeDirectory}, second.discover);
    await Promise.all([a(PHASE), b(PHASE)]);
    notifySkillWrite(first.file);
    await Promise.all([a(PHASE), b(PHASE)]);
    assert.equal(first.discover.mock.callCount(), 2);
    assert.equal(second.discover.mock.callCount(), 1);
    notifySkillWrite();
    await Promise.all([a(PHASE), b(PHASE)]);
    assert.equal(first.discover.mock.callCount(), 3);
    assert.equal(second.discover.mock.callCount(), 2);
});

test('changed conditions and project trust are applied even without a watch event', async t => {
    interceptWatch(t);
    const {options, discover} = fixture(t);
    let hidden = false;
    let trusted = true;
    options.readConditions = () => ({hidden});
    options.projectTrust = () => trusted;
    const select = createWatchedSelection(options, discover);
    assert.equal((await select(PHASE)).length, 1);
    hidden = true;
    assert.deepEqual(await select(PHASE), []);
    hidden = false;
    assert.equal((await select(PHASE)).length, 1);
    trusted = false;
    assert.deepEqual(await select(PHASE), []);
    trusted = true;
    assert.equal((await select(PHASE)).length, 1);
});

test('external events invalidate continuations and missing notifications are caught on user turns', async t => {
    const handles = interceptWatch(t);
    const {options, discover, file, folder, directory} = fixture(t);
    const select = createWatchedSelection(options, discover);
    await select(PHASE);
    fs.writeFileSync(file, 'event');
    handles.get(folder).emit('change', 'change', join('example', 'SKILL.md'));
    assert.equal((await select(PHASE))[0].description, 'event');
    fs.writeFileSync(file, 'missed event');
    assert.equal((await select('user_turn'))[0].description, 'missed event');
    fs.writeFileSync(join(directory, '.skill-meta.json'), '{}');
    await select('user_turn');
    fs.writeFileSync(join(options.homeDirectory, '.comate', 'skill.json'), '{}');
    await select(PHASE);
    assert.equal(discover.mock.callCount(), 5);
});

test('a write during discovery discards the in-flight result before returning it', async t => {
    interceptWatch(t);
    const {options, discover, file} = fixture(t);
    const select = createWatchedSelection(options, (...args) => {
        const rows = discover(...args);
        if (discover.mock.callCount() === 1) {
            fs.writeFileSync(file, 'changed while scanning');
            notifySkillWrite(file);
        }
        return rows;
    });
    assert.equal((await select(PHASE))[0].description, 'changed while scanning');
    assert.equal(discover.mock.callCount(), 2);
});

for (const failure of ['registration', 'runtime']) {
    test('watch ' + failure + ' failure falls back to live discovery', async t => {
        const handles = interceptWatch(t, failure === 'registration');
        const {options, discover, file, folder} = fixture(t);
        const select = createWatchedSelection(options, discover);
        assert.equal((await select(PHASE))[0].description, 'first');
        if (failure === 'runtime') {
            handles.get(folder).emit('error', new Error('Watcher stopped'));
        }
        assert.equal(handles.size, 0);
        for (const value of ['other', 'third']) {
            fs.writeFileSync(file, value);
            assert.equal((await select(PHASE))[0].description, value);
        }
        assert.equal(discover.mock.callCount(), 3);
    });
}

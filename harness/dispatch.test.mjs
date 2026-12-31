import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {createToolExecutor} from './dispatch.mjs';

function fixture(t, approve) {
    const temp = mkdtempSync(join(tmpdir(), 'omc-harness-'));
    t.after(() => rmSync(temp, {recursive: true, force: true}));
    const root = join(temp, 'test project');
    mkdirSync(root);
    const approvals = [];
    const executor = createToolExecutor({
        root,
        approve: approve ?? (async use => {
            approvals.push({name: use.name, input: use.input});
            return true;
        }),
    });
    t.after(() => executor.close());
    return {root, executor, approvals};
}

const snapshot = output => /^snapshot: ([\w-]+)/.exec(output)?.[1];

test('exposes the six canonical tool schemas', t => {
    const {executor} = fixture(t);
    assert.deepEqual(executor.tools.map(tool => tool.name), ['read', 'EditSafe', 'BashEnhanced', 'WaitTask', 'StopTask', 'WebSearch']);
    for (const tool of executor.tools) {
        assert.equal(typeof tool.description, 'string');
        assert.equal(tool.inputSchema.type, 'object');
    }
});

test('read runs without approval and returns a snapshot', async t => {
    const {root, executor, approvals} = fixture(t);
    writeFileSync(join(root, 'sample'), 'hello');
    const result = await executor.execute({id: '1', name: 'read', input: {file_path: 'sample'}}, t.signal);
    assert.equal(result.isError, false);
    assert.ok(snapshot(result.text));
    assert.match(result.text, /hello/);
    assert.equal(approvals.length, 0);
});

test('WaitTask is read-only and skips approval', async t => {
    const {executor, approvals} = fixture(t);
    const result = await executor.execute({id: '1', name: 'WaitTask', input: {task_id: 'missing'}}, t.signal);
    assert.equal(result.isError, true);
    assert.equal(approvals.length, 0);
});

test('EditSafe requires approval and applies edits when approved', async t => {
    const {root, executor, approvals} = fixture(t);
    const file = join(root, 'sample');
    writeFileSync(file, 'before');
    const id = snapshot((await executor.execute({id: '1', name: 'read', input: {file_path: file}}, t.signal)).text);
    const edit = {file_path: file, snapshot: id, old_string: 'before', new_string: 'after'};
    const result = await executor.execute({id: '2', name: 'EditSafe', input: edit}, t.signal);
    assert.equal(result.isError, false);
    assert.equal(readFileSync(file, 'utf8'), 'after');
    assert.equal(approvals.length, 1);
    assert.deepEqual(approvals[0], {name: 'EditSafe', input: edit});
});

test('a denied edit does not touch the file and reports the denial', async t => {
    const temp = mkdtempSync(join(tmpdir(), 'omc-harness-'));
    t.after(() => rmSync(temp, {recursive: true, force: true}));
    const root = join(temp, 'test project');
    mkdirSync(root);
    const executor = createToolExecutor({root, approve: async () => false});
    t.after(() => executor.close());
    const file = join(root, 'sample');
    writeFileSync(file, 'before');
    const id = snapshot((await executor.execute({id: '1', name: 'read', input: {file_path: file}}, t.signal)).text);
    const result = await executor.execute({id: '2', name: 'EditSafe', input: {
        file_path: file, snapshot: id, old_string: 'before', new_string: 'after',
    }}, t.signal);
    assert.equal(result.isError, true);
    assert.match(result.text, /denied/);
    assert.equal(readFileSync(file, 'utf8'), 'before');
});

test('unknown tools, invalid input shapes and validation failures become error results', async t => {
    const {executor} = fixture(t);
    for (const input of [null, [], 'x']) {
        const result = await executor.execute({id: '1', name: 'read', input}, t.signal);
        assert.equal(result.isError, true);
    }
    const unknown = await executor.execute({id: '1', name: 'Nope', input: {}}, t.signal);
    assert.equal(unknown.isError, true);
    assert.match(unknown.text, /Unknown tool/);
    const missing = await executor.execute({id: '1', name: 'read', input: {}}, t.signal);
    assert.equal(missing.isError, true);
    assert.match(missing.text, /Required fields/);
    const extra = await executor.execute({id: '1', name: 'read', input: {file_path: 'x', bogus: 1}}, t.signal);
    assert.equal(extra.isError, true);
    assert.match(extra.text, /Unknown parameter/);
});

test('execution errors surface as error results instead of rejecting', async t => {
    const {executor} = fixture(t);
    const result = await executor.execute({id: '1', name: 'read', input: {file_path: 'missing-file'}}, t.signal);
    assert.equal(result.isError, true);
    assert.ok(result.text.length > 0);
});

test('BashEnhanced runs approved commands inside the workspace', async t => {
    const {root, executor, approvals} = fixture(t);
    const result = await executor.execute({id: '1', name: 'BashEnhanced', input: {command: 'pwd'}}, t.signal);
    assert.equal(result.isError, false);
    assert.match(result.text, /exit code 0/);
    assert.ok(result.text.includes(realpathSync(root)));
    assert.equal(approvals.length, 1);
    assert.equal(approvals[0].input.command, 'pwd');
});

test('WebSearch is read-only, skips approval and runs against the injected endpoint', async t => {
    const {executor, approvals, root} = fixture(t);
    const html = '<div class="result results_links"><a class="result__a" href="https://example.org/a">A</a>'
        + '<a class="result__snippet" href="#">S</a></div>';
    const search = createToolExecutor({
        root,
        approve: async () => true,
        web: {endpoint: 'http://example.invalid/s', fetchImpl: async () => ({ok: true, status: 200, text: async () => html})},
    });
    t.after(() => search.close());
    const result = await search.execute({id: '1', name: 'WebSearch', input: {query: 'example'}}, t.signal);
    assert.equal(result.isError, false);
    assert.match(result.text, /https:\/\/example\.org\/a/);
    const bad = await executor.execute({id: '2', name: 'WebSearch', input: {query: 'x', extra: 1}}, t.signal);
    assert.equal(bad.isError, true);
    assert.equal(approvals.length, 0);
});

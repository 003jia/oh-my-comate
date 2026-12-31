import assert from 'node:assert/strict';
import {existsSync, mkdtempSync, readFileSync, rmSync, statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {createSessionLog} from './session.mjs';

/** Create a disposable directory for one session-log test. */
function scratchDir(t) {
    const dir = mkdtempSync(join(tmpdir(), 'omc-session-acceptance-'));
    t.after(() => rmSync(dir, {recursive: true, force: true}));
    return dir;
}

/** Parse a JSONL file into entries, asserting every record occupies its own line. */
function readEntries(path) {
    const raw = readFileSync(path, 'utf8');
    assert.ok(raw.endsWith('\n'), 'JSONL file must end with a newline');
    const lines = raw.slice(0, -1).split('\n');
    return {raw, lines, entries: lines.map(line => JSON.parse(line))};
}

/** Drop the generated ts so the payload can be compared exactly. */
function stripTs(entry) {
    const {ts, ...rest} = entry;
    return rest;
}

test('createSessionLog exposes {path, record} and creates missing directories', t => {
    const dir = join(scratchDir(t), 'nested', 'deeper', 'sessions');
    assert.equal(existsSync(dir), false);
    const log = createSessionLog({dir, id: 'accept-1'});
    assert.equal(log.path, join(dir, 'accept-1.jsonl'));
    assert.equal(typeof log.record, 'function');
    assert.equal(existsSync(dir), true, 'directory must exist right after createSessionLog');
    log.record({type: 'user', content: 'hello'});
    assert.equal(existsSync(log.path), true);
    assert.equal(statSync(log.path).isFile(), true);
});

test('every record is one JSON line with complete fields and a numeric ts', t => {
    const dir = scratchDir(t);
    const log = createSessionLog({dir, id: 'entries'});
    const before = Date.now();
    log.record({type: 'user', content: '读取 package.json'});
    log.record({
        type: 'assistant',
        content: [
            {type: 'text', text: '好的'},
            {type: 'tool_use', id: 'call-1', name: 'read', input: {file_path: 'a.txt'}},
        ],
        stopReason: 'tool_use',
    });
    log.record({type: 'tool', toolUseId: 'call-1', name: 'read', text: 'line1\nline2', isError: false});
    log.record({type: 'meta', note: 'session start', nested: {ok: true}});
    const after = Date.now();

    const {lines, entries} = readEntries(log.path);
    assert.equal(lines.length, 4, 'each record must occupy exactly one line');
    assert.deepEqual(entries.map(entry => entry.type), ['user', 'assistant', 'tool', 'meta']);
    assert.deepEqual(stripTs(entries[0]), {type: 'user', content: '读取 package.json'});
    assert.deepEqual(stripTs(entries[1]), {
        type: 'assistant',
        content: [
            {type: 'text', text: '好的'},
            {type: 'tool_use', id: 'call-1', name: 'read', input: {file_path: 'a.txt'}},
        ],
        stopReason: 'tool_use',
    });
    assert.deepEqual(stripTs(entries[2]), {
        type: 'tool', toolUseId: 'call-1', name: 'read', text: 'line1\nline2', isError: false,
    });
    assert.deepEqual(stripTs(entries[3]), {type: 'meta', note: 'session start', nested: {ok: true}});
    for (const entry of entries) {
        assert.equal(typeof entry.ts, 'number');
        assert.ok(Number.isFinite(entry.ts));
        assert.ok(entry.ts >= before && entry.ts <= after,
            `ts ${entry.ts} must be a millisecond epoch inside the test window`);
    }
});

test('records append and reopening the same id keeps earlier lines intact', t => {
    const dir = scratchDir(t);
    const first = createSessionLog({dir, id: 'shared'});
    first.record({type: 'user', content: 'one'});
    first.record({type: 'assistant', content: [{type: 'text', text: 'two'}], stopReason: 'end_turn'});

    const second = createSessionLog({dir, id: 'shared'});
    assert.equal(second.path, first.path);
    second.record({type: 'tool', toolUseId: 'u1', name: 'BashEnhanced', text: 'three', isError: true});

    const {entries} = readEntries(first.path);
    assert.equal(entries.length, 3);
    assert.deepEqual(stripTs(entries[0]), {type: 'user', content: 'one'});
    assert.deepEqual(stripTs(entries[1]), {
        type: 'assistant', content: [{type: 'text', text: 'two'}], stopReason: 'end_turn',
    });
    assert.deepEqual(stripTs(entries[2]), {
        type: 'tool', toolUseId: 'u1', name: 'BashEnhanced', text: 'three', isError: true,
    });
});

test('different ids write to separate files', t => {
    const dir = scratchDir(t);
    const alpha = createSessionLog({dir, id: 'alpha'});
    const beta = createSessionLog({dir, id: 'beta'});
    assert.notEqual(alpha.path, beta.path);
    alpha.record({type: 'user', content: 'a'});
    beta.record({type: 'user', content: 'b'});
    beta.record({type: 'user', content: 'b2'});
    assert.deepEqual(readEntries(alpha.path).entries.map(entry => entry.content), ['a']);
    assert.deepEqual(readEntries(beta.path).entries.map(entry => entry.content), ['b', 'b2']);
});

test('payload text containing newlines and JSON syntax stays on a single JSONL line', t => {
    const dir = scratchDir(t);
    const log = createSessionLog({dir, id: 'special'});
    const text = 'first\n{"type":"fake"}\nlast "quoted" \\ \t 中文';
    log.record({type: 'tool', toolUseId: 'x', name: 'BashEnhanced', text, isError: false});
    log.record({type: 'assistant', content: [{type: 'text', text}], stopReason: 'end_turn'});

    const {lines, entries} = readEntries(log.path);
    assert.equal(lines.length, 2);
    assert.equal(stripTs(entries[0]).text, text);
    assert.equal(stripTs(entries[1]).content[0].text, text);
});

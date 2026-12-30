/** @file Exercise the exact staged page renderer with only its host byte limit supplied locally. */
import assert from 'node:assert/strict';
import {copyFile, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {pathToFileURL} from 'node:url';

/** @const {number} The limit includes the envelope, numbered text and metadata. */
const MAX_BYTES = 48 * 1024;

/**
 * Supply the SDK's single constant as a test fixture. No SDK installation is required.
 * @return {Promise<Function>} Unmodified renderer used in the local build.
 */
async function loadRenderer() {
    const dir = await mkdtemp(join(tmpdir(), 'read-page-'));
    try {
        const path = join(dir, 'read-page.js');
        await copyFile(new URL('./read-page.js', import.meta.url), path);
        await writeFile(join(dir, 'package.json'), '{"type":"module"}\n');
        await writeFile(join(dir, 'file-text.js'), 'export const COMATE_READ_FILE_LARGE_CONTENT_BYTES = 49152;\n');
        const {renderReadPage} = await import(pathToFileURL(path));
        return renderReadPage;
    }
    finally {
        await rm(dir, {recursive: true, force: true});
    }
}

/** @const {Function} The same ESM implementation used by the patched Read handler. */
const render = await loadRenderer();

/**
 * Verify what the model receives, including the serialized continuation position.
 * @param {string} input File content.
 * @param {Object} cursor Requested range.
 * @return {Object} Text and decoded metadata.
 */
function read(input, cursor = {}) {
    const {output, metadata} = render(input, cursor);
    const bytes = Buffer.byteLength(output);
    assert.ok(bytes <= MAX_BYTES);
    const envelope = /^<file>\n([\s\S]*)\n<\/file>\n<metadata>(.+)<\/metadata>$/u.exec(output);
    assert.ok(envelope);
    assert.deepEqual(JSON.parse(envelope[2]), metadata);
    return {body: envelope[1], metadata, bytes};
}

test('the complete 48 KiB message fits exactly and one extra byte needs another page', () => {
    const overhead = read('x').bytes - 1;
    for (const delta of [-1, 0, 1]) {
        const input = 'x'.repeat(MAX_BYTES - overhead + delta);
        const first = read(input);
        if (delta <= 0) {
            assert.equal(first.bytes, MAX_BYTES + delta);
            assert.equal(first.metadata.status, 'complete');
            assert.equal(first.metadata.next, null);
            continue;
        }
        assert.equal(first.metadata.status, 'partial');
        const last = read(input, first.metadata.next);
        assert.equal(last.metadata.next, null);
        assert.equal(first.body.split('→')[1] + last.body.split('→')[1], input);
    }
});

test('a long Unicode line resumes at the next scalar and stops at the requested line', () => {
    const line = '中🙂α→'.repeat(21000);
    const input = 'first\r\n' + line + '\r\nlast';
    let cursor = {offset: 2, limit: 1};
    let result = '';
    let pages = 0;
    while (cursor) {
        assert.ok(++pages < 10);
        const {body, metadata} = read(input, cursor);
        assert.equal(metadata.startLine, 2);
        assert.equal(metadata.endLine, 2);
        assert.equal(metadata.eof, false);
        assert.equal(metadata.startColumn, Array.from(result).length + 1);
        assert.match(body, /^ +2→/);
        result += body.slice(body.indexOf('→') + 1);
        cursor = metadata.next;
        if (cursor) {
            assert.equal(metadata.status, 'partial');
            assert.equal(metadata.endColumn, Array.from(result).length);
            assert.deepEqual(cursor, {offset: 2, limit: 1, column: metadata.endColumn + 1});
        }
    }
    assert.ok(pages > 1);
    assert.equal(result, line);
});

test('a bounded multi-page range retains complete lines without overlap', () => {
    const rows = Array.from({length: 3000}, (_, i) => String(i + 1).padEnd(90, 'a'));
    const input = rows.join('\n');
    let cursor = {offset: 302, limit: 1999};
    let number = 302;
    let pages = 0;
    while (cursor) {
        assert.ok(++pages < 10);
        const {body, metadata} = read(input, cursor);
        assert.equal(metadata.startLine, number);
        for (const line of body.split('\n')) {
            assert.equal(line, String(number).padStart(6, ' ') + '→' + rows[number - 1]);
            number++;
        }
        assert.equal(metadata.endLine, number - 1);
        assert.equal(metadata.eof, false);
        cursor = metadata.next;
        if (cursor) {
            assert.deepEqual(cursor, {offset: number, limit: 2301 - number});
        }
    }
    assert.ok(pages > 1);
    assert.equal(number, 2301);
});

test('empty input, mixed line endings and a cursor beyond EOF are unambiguous', () => {
    const mixed = read('a\r\nb\n\r\nc\n');
    assert.equal(mixed.body, '     1→a\r\n     2→b\n     3→\r\n     4→c');
    assert.equal(mixed.metadata.totalLines, 4);
    assert.equal(mixed.metadata.eof, true);
    for (const page of [read(''), read('a\nb', {offset: 3})]) {
        assert.equal(page.metadata.status, 'eof');
        assert.equal(page.metadata.next, null);
        assert.equal(page.metadata.startLine, null);
        assert.equal(page.metadata.endLine, null);
        assert.equal(page.body, '');
    }
});

test('invalid ranges and out-of-bounds scalar columns return an actionable error', () => {
    for (const args of [{limit: 0}, {offset: -1}, {offset: 1.3}, {column: 0}, {limit: 2 ** 53}]) {
        assert.match(render('🙂a', args).error, /positive integer/);
    }
    assert.match(render('🙂a', {column: 3}).error, /Invalid continuation column/);
    assert.equal(read('🙂a', {column: 2}).body, '     1→a');
});

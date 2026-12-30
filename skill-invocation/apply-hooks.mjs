/** @file Add synchronous Skill invalidation at the shared file and process exits in a staged Comate SDK. */
import {createHash} from 'node:crypto';
import {lstat, readFile, realpath, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import assert from 'node:assert/strict';

/**
 * Read one known SDK source. Validate the entire patch set before writing either file.
 * @param {string} root Canonical SDK dist directory.
 * @param {string} name Relative source path.
 * @param {string} expected SHA-256 of the supported unmodified source.
 * @return {Promise<Object>} Checked source and destination.
 */
async function source(root, name, expected) {
    const file = join(root, name);
    assert.equal(await realpath(file), file, 'Refusing a linked patch target: ' + name);
    assert.equal((await lstat(file)).nlink, 1);
    const content = await readFile(file, 'utf8');
    const hash = createHash('sha256').update(content).digest('hex');
    assert.equal(hash, expected, 'Unsupported SDK source: ' + name);
    return {file, content};
}

/**
 * Replace exactly the expected number of occurrences in an already validated source.
 * @param {string} text Original source.
 * @param {string} anchor Exact marker.
 * @param {string} change Replacement text.
 * @param {number} expected Number of occurrences.
 * @return {string} Rewritten source.
 */
function substitute(text, anchor, change, expected = 1) {
    const pieces = text.split(anchor);
    assert.equal(pieces.length, expected + 1, 'Unexpected SDK marker: ' + anchor);
    return pieces.join(change);
}

/**
 * Keep observer failure separate from a successful file mutation.
 * @param {string} text File primitives source.
 * @return {string} Instrumented source.
 */
function patchFiles(text) {
    const write = '    getOrThrow(await fs.writeFile(path, content, signal));';
    const remove = '    getOrThrow(await fs.remove(path, signal ? { abortSignal: signal } : undefined));';
    const observer = [
        '',
        '    try {',
        '        notifySkillWrite(path);',
        '    }',
        '    catch {',
        '        // The write already succeeded. An observer failure cannot undo it.',
        '    }',
    ].join('\n');
    const imported = 'import {notifySkillWrite} from \'../../host/node/skill-watch.js\';\n' + text;
    return substitute(substitute(imported, write, write + observer), remove, remove + observer);
}

/**
 * Observe real shell launches, including failed, cancelled, background and promoted processes.
 * Classify the original approved command, before sandbox and output-filter wrappers.
 * @param {string} text Command host source.
 * @return {string} Instrumented source.
 */
function patchCommands(text) {
    let result = [
        'import {notifySkillWrite} from \'./skill-watch.js\';',
        'import {isComateReadOnlyCommand} from \'../../../policy/permissions/readonly-commands.js\';',
        text,
    ].join('\n');
    result = substitute(result, 'const launch = (...args)', 'const launch = (originalCommand, ...args)');
    result = substitute(result, 'launch(executable, cwd,', 'launch(command, executable, cwd,', 2);
    const previous = '        void child.finished.finally(() => processes.delete(child)).catch(() => { });';
    return substitute(result, previous, [
        '        const mayWrite = !isComateReadOnlyCommand(originalCommand);',
        '        void child.finished.finally(() => {',
        '            processes.delete(child);',
        '            if (mayWrite) {',
        '                notifySkillWrite();',
        '            }',
        '        }).catch(() => { });',
    ].join('\n'));
}

/**
 * Apply both changes exclusively to the supplied SDK staging directory.
 * @param {string} directory SDK dist target.
 * @return {Promise<void>} Completes once both writes finish.
 */
async function apply(directory) {
    assert.ok(directory, 'Usage: node apply-hooks.mjs <sdk-dist>');
    const root = await realpath(directory);
    assert.ok(!root.includes('.app/') && root.endsWith('/node_modules/@comate/agent-sdk/dist'));
    const [files, commands] = await Promise.all([
        source(root, 'tools/builtin/files/file-system.js',
            'ad30df53098db5d35ab7cd3ab8f2e5114296fd6dca90fb4b27d03f5d5ca9ee2b'),
        source(root, 'tools/host/node/command.js',
            '3b35bc658e889ade16a0988f31d6d8b3925b71e5d7227a4a7ff9d10420662423'),
        source(root, 'policy/permissions/readonly-commands.js',
            'd8ad324753766f6497d9f45a1a30df9709a0a56b412c3866bc2f379305055989'),
    ]);
    const fileSource = patchFiles(files.content);
    const commandSource = patchCommands(commands.content);
    await Promise.all([writeFile(files.file, fileSource), writeFile(commands.file, commandSource)]);
}

await apply(process.argv[2]);

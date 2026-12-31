/** @file Integrate the event-driven discovery cache into an isolated Skill3 SDK. */
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {lstatSync, readFileSync, realpathSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';

const SDK = realpathSync(process.argv[2]);
const HOST = join(SDK, 'tools/host/node');
assert.ok(!SDK.includes('.app/') && SDK.endsWith('/node_modules/@comate/agent-sdk/dist'));
assert.equal(realpathSync(HOST), HOST);

/**
 * Only patch the known predecessor once.
 * @param {string} name File basename.
 * @param {string} digest Expected digest.
 * @param {Array} edits Literal replacements.
 */
function patch(name, digest, edits) {
    const file = join(HOST, name);
    assert.equal(realpathSync(file), file);
    assert.equal(lstatSync(file).nlink, 1);
    let content = readFileSync(file, 'utf8');
    assert.equal(createHash('sha256').update(content).digest('hex'), digest, name);
    for (const [before, after] of edits) {
        assert.equal(content.split(before).length, 2, before);
        content = content.replace(before, () => after);
    }
    writeFileSync(file, content);
    execFileSync(process.execPath, ['--check', file]);
}

const WATCH = join(HOST, 'skill-watch.js');
writeFileSync(WATCH, readFileSync(new URL('./skill-watch.js', import.meta.url)), {flag: 'wx'});
execFileSync(process.execPath, ['--check', WATCH]);

// Include empty skill directories in the fast check. A new SKILL.md in an existing folder
// changes that folder's contents without touching the top-level directory timestamp.
patch('skill-sources.js', 'e365280e4f6583048b12c8c71bc51f2464e9bb1cf0e359411ae9b399d74bb4b1', [
    ['async function children(fs, folder, excludeDirs = []) {',
        'async function children(fs, folder, excludeDirs = [], inspect) {'],
    ['        if (await validSkill(fs, directory))',
        '        inspect?.(directory);\n        if (await validSkill(fs, directory))'],
    ['await children(fs, folder, spec.excludeDirs)', 'await children(fs, folder, spec.excludeDirs, input.inspect)'],
    ['await children(fs, folder)', 'await children(fs, folder, [], input.inspect)'],
    ["await children(fs, path.join(plugin.directory, 'skills'))",
        "await children(fs, path.join(plugin.directory, 'skills'), [], input.inspect)"],
]);

patch('skill-registry.js', '9e74b0c758c77a446a06dbe991203abdf5baeb896dfc66981ce1ddd2d9c8a2ff', [
    ['import {createSkillMetadataCache}', "import {createWatchedSelection} from './skill-watch.js';\nimport {createSkillMetadataCache}"],
    ['const selectFiles = async () => {', 'const selectFiles = async (policy, track) => {'],
    ['...(options.projectTrust ? { projectTrust: options.projectTrust } : {}),',
        'projectTrust: policy?.projectTrust ?? options.projectTrust,\n                inspect: policy?.inspect,'],
    ['            options.readConditions?.() ?? {},', '            policy?.facts ?? options.readConditions?.() ?? {},'],
    ['        const candidates = new Map();', '        track?.(sources);\n        const candidates = new Map();'],
    ['    const catalog = (files) => files',
        '    const listFiles = createWatchedSelection({...options, homeDirectory, workspaceRoot}, selectFiles);\n'
            + '    const catalog = (files) => files'],
    ['async list(input) {\n            const files = await selectFiles();',
        'async list(input) {\n            const files = await listFiles(input.phase);'],
    ['                await state.scanner.scan(targets, (await options.readConditions?.()) ?? {});\n            }',
        '                await state.scanner.scan(targets, (await options.readConditions?.()) ?? {});\n'
            + '            } else if (state.scanner.hasTargets()) {\n'
            + '                await state.scanner.scan([], (await options.readConditions?.()) ?? {});\n            }'],
]);

// Nested scopes depend on the latest tool paths. Keep them private to the original session.
patch('nested-skills.js', 'bd9dacb44e8fd39bf8e722d212ea468ee147ebffaab6b882ce9901ffa99b5c2b', [
    ['/** Comate nested scanner; directory caches include failed/empty reads until reset. */',
        '/** Keep the last active targets, never share nested selection between sessions. */'],
    ['    const cache = new Map();', '    let previous = [];'],
    ['        async scan(targets, facts) {\n            if (!targets.length)\n                return snapshot;',
        '        hasTargets() { return previous.length > 0; },\n'
            + '        async scan(targets, facts) {\n'
            + '            if (targets.length) previous = targets.slice();\n'
            + '            else targets = previous;\n'
            + '            if (!targets.length) return snapshot;'],
    ['                let pending = cache.get(dir);\n                if (!pending) {\n'
        + '                    pending = scanLevel(dir, facts).catch(() => []);\n'
        + '                    cache.set(dir, pending);\n                }',
        '                const pending = scanLevel(dir, facts).catch(() => []);'],
    ['            cache.clear();', '            previous = [];'],
]);

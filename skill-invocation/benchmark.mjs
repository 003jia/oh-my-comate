/** @file Compare local V12 Skill catalog assembly. No model calls or telemetry. */
import assert from 'node:assert/strict';
import {homedir} from 'node:os';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createSkillRanker} from './recommend.mjs';

if (process.argv.length !== 5 && !(process.argv.length === 6 && process.argv[5] === '--same-ranking')) {
    throw new Error('Usage: node benchmark.mjs OLD_SDK_DIST NEW_SDK_DIST TEST_WORKSPACE');
}

/** @const {string} A dedicated existing workspace, identical for both variants. */
const WORKSPACE = resolve(process.argv[4]);

/** @const {string[]} Fixed questions. */
const QUERIES = [
    '只用内置 Read 读取 sample.txt。仅输出 CHECK= 后面的值。不要执行其他操作。',
    'Java 项目需要用 JUnit 和 Mockito 编写单元测试。请仅回答最匹配的技能英文名，不要调用工具。',
    '给我做个ppt',
    '导出excel',
];

/**
 * Import runtime components, without including module loading in the timing.
 * @param {string} path SDK dist path.
 * @return {Promise<Object>} Runtime methods.
 */
async function sdk(path) {
    const files = ['tools/host/node/skill-registry', 'context/capability/catalog-provider', 'tools/skills/registry'];
    const modules = await Promise.all(files.map(f => import(pathToFileURL(join(resolve(path), f + '.js')).href)));
    return Object.assign({}, ...modules);
}

/**
 * Initialize an independent registry and view.
 * @param {Object} module SDK methods.
 * @return {Object} Initialized provider and registry.
 */
function create(module) {
    const skills = module.createNodeComateSkillRegistry({workspaceRoot: WORKSPACE, homeDirectory: homedir()});
    return {skills, view: module.createCapabilityCatalogProvider({skills})};
}

/**
 * Collect and commit the real model-facing directory, with no subagents or other context providers.
 * @param {Object} provider Registry and provider.
 * @param {string} text Question.
 * @return {Promise<Object>} Measurements.
 */
async function measure(provider, text, phase = 'session_start') {
    const input = {
        request: {sessionId: 'offline', text, mode: 'AGENT', strategy: {agentVersion: 12, promptVersion: 'v12'}},
        phase,
        model: {id: 'DeepSeek-V4.1-Flash'},
        mode: 'AGENT',
    };
    const start = performance.now();
    const {items} = await provider.view.collect(input);
    provider.view.commit(input, items);
    const ms = performance.now() - start;
    const content = items.find(i => i.id === 'capability:skills')?.content || '';
    return {ms, bytes: Buffer.byteLength(content), content};
}

/**
 * Median and nearest-rank 95th percentile.
 * @param {number[]} values Measurements in milliseconds.
 * @return {Object} Recorded summary.
 */
function stats(values) {
    const sorted = values.slice().sort((a, b) => a - b);
    const size = sorted.length;
    const median = (sorted[Math.floor((size - 1) / 2)] + sorted[Math.floor(size / 2)]) / 2;
    return {n: size, medianMs: +median.toFixed(3), p95Ms: +sorted[Math.ceil(0.95 * size) - 1].toFixed(3)};
}

/**
 * Time both variants, interleaving execution order within each of four tasks.
 * @return {Promise<void>} Aggregate measurements without local skill files.
 */
async function main() {
    const modules = await Promise.all(process.argv.slice(2, 4).map(sdk));
    const providers = modules.map(create);
    const before = await providers[0].skills.list({sessionId: 'offline', phase: 'session_start'});
    const visible = before.skills.filter(modules[0].isSkillAdvertised);
    const rank = createSkillRanker();
    const cases = [];
    for (const text of QUERIES) {
        const a = await measure(providers[0], text);
        const b = await measure(providers[1], text);
        const picks = rank(visible, text);
        assert.ok(visible.length > 0 && picks.length <= 3);
        if (process.argv.includes('--same-ranking')) {
            assert.equal(a.content, b.content);
        }
        const normalized = picks.map(({skill}) => {
            const ambiguous = visible.some(other => other.name === skill.name && other.path !== skill.path);
            return ambiguous ? skill : {...skill, path: undefined};
        });
        assert.equal(b.content, modules[1].renderSkillCatalog(normalized));
        assert.ok(picks.every((row, i) => i === 0 || picks[i - 1].score >= row.score));
        cases.push({text, previousBytes: a.bytes, newBytes: b.bytes, names: picks.map(row => row.skill.name)});
    }
    const result = {node: process.version, visible: visible.length, cases};
    for (const [key, n] of [['freshRegistry', 16], ['reusedRegistry', 48], ['toolContinuation', 48]]) {
        const times = [[], []];
        for (let i = 0; i < n; i++) {
            const order = (i + Math.floor(i / 4)) % 2 === 0 ? [0, 1] : [1, 0];
            for (const index of order) {
                const provider = key === 'freshRegistry' ? create(modules[index]) : providers[index];
                const phase = key === 'toolContinuation' ? 'tool_continuation' : 'session_start';
                const reading = await measure(provider, QUERIES[i % 4], phase);
                times[index].push(reading.ms);
            }
        }
        result[key] = {A: stats(times[0]), B: stats(times[1])};
    }
    const times = [];
    for (let i = 0; i < 500; i++) {
        const start = performance.now();
        rank(visible, QUERIES[i % 4]);
        times.push(performance.now() - start);
    }
    result.rankOnly = stats(times);
    console.log(JSON.stringify(result, null, 2));
}

await main();

/** @file Offline tests for ranking the descriptors supplied by the host. */
import assert from 'node:assert/strict';
import test from 'node:test';
import {MAX_RECOMMENDATIONS, createSkillRanker, userQuery} from './recommend.mjs';

/** @const {Array} Four matching candidates in deliberately non-alphabetical order and two unrelated ones. */
const CATALOG = [
    {name: 'zulu', description: 'saffron', tags: ['saffron']},
    {name: 'alpha', description: 'saffron', tags: ['saffron']},
    {name: 'other', description: 'saffron', tags: ['saffron']},
    {name: 'spices', description: 'saffron cumin', tags: ['saffron']},
    {name: 'lark-calendar', description: '飞书日程'},
    {name: 'lark-doc', description: '飞书文档'},
];

/**
 * Extract names without tying the tests to a particular scoring formula.
 * @param {Array} matches Ordered results from a ranker.
 * @return {string[]} Skill identifiers.
 */
function names(matches) {
    return matches.map(match => match.skill.name);
}

test('strongest match first, stable ties and at most three distinct names', () => {
    const rank = createSkillRanker();
    const matches = rank([CATALOG[0], ...CATALOG], 'SAFFRON cumin');
    assert.equal(MAX_RECOMMENDATIONS, 3);
    assert.deepEqual(names(matches), ['spices', 'zulu', 'alpha']);
    assert.ok(matches[0].score > matches[1].score);
    assert.equal(matches[1].score, matches[2].score);
});

test('weak or missing matches never fill unused slots', () => {
    const rank = createSkillRanker();
    assert.deepEqual(rank([], '飞书文档'), []);
    for (const query of ['', '帮我查看文件', 'please read saffron.md', 'astronomy']) {
        assert.deepEqual(rank(CATALOG, query), []);
    }
    assert.deepEqual(names(rank(CATALOG, '给我创建飞书文档')), ['lark-doc']);
    assert.deepEqual(names(rank(CATALOG, '飞书文档 飞书日程')), ['lark-calendar', 'lark-doc']);
});

test('explicit mentions suppress competing lexical matches', () => {
    const rank = createSkillRanker();
    assert.deepEqual(names(rank(CATALOG, '/other saffron cumin')), ['other']);
    assert.deepEqual(names(rank(CATALOG, '/other @alpha saffron')), ['alpha', 'other']);
});

test('a skill hidden upstream disappears from the previously indexed catalog, even by name', () => {
    const rank = createSkillRanker();
    assert.deepEqual(names(rank(CATALOG, '/zulu')), ['zulu']);
    // Host applies visibility before ranking. No Comate policy implementation is needed here.
    const visible = CATALOG.filter(row => row.name !== 'zulu');
    assert.deepEqual(rank(visible, '/zulu'), []);
    assert.deepEqual(names(rank(visible, 'saffron')), ['alpha', 'other', 'spices']);
});

test('metadata edits replace old terms and the brief keeps the current path', () => {
    const rank = createSkillRanker();
    const row = {name: 'spices', metadata: {keywords: ['cumin']}, description: '🌶'.repeat(200), path: 'a'};
    const other = {name: 'music', description: 'piano'};
    assert.deepEqual(names(rank([row, other], 'cumin')), ['spices']);
    row.metadata.keywords = ['paprika'];
    assert.deepEqual(rank([row, other], 'cumin'), []);
    assert.deepEqual(names(rank([row, other], 'paprika')), ['spices']);
    const [match] = rank([{...row, path: 'b'}, other], 'paprika');
    assert.equal(match.skill.path, 'b');
    assert.equal(match.skill.description, '🌶'.repeat(179) + '…');
    assert.equal(row.description, '🌶'.repeat(200));
});

test('only the current user request contributes to ranking', () => {
    const text = '<user-query>飞书文档</user-query><comate_context>/zulu';
    assert.equal(userQuery({text}), '飞书文档');
    const input = [
        {type: 'image', text: '/other'},
        {type: 'text', text: '飞书文档<query_extension>/alpha</query_extension>'},
    ];
    const query = userQuery({input});
    assert.equal(query, '飞书文档');
    assert.deepEqual(names(createSkillRanker()(CATALOG, query)), ['lark-doc']);
});

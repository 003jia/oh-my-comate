/** @file Offline relevance search over eligible skill descriptors. No body or conversation storage. */

/** @const {number} Upper bound for both automatic and interactive searches. */
export const MAX_RECOMMENDATIONS = 3;

/** @const {Set<string>} Common intent scaffolding alone cannot identify a specialty. */
const STOP = new Set((
    '帮我 给我 请帮 请给 帮忙 现在 当前 一下 这个 那个 一个 只有 仅用 只用 不要 如何 怎么 为什么 我们'
    + ' 生成一个 给我一个 一个 生成一 创建一 当前工作 工作区 编号 提示 找出 结构 目录结构 文件内容 项目的'
    + ' 用户 需要 使用 工具 内容 目录 文件 打开 读取 查看 保存 本地 修改 改成 写入 第一 返回 输出 运行 执行'
    + ' 生成 创建 制作 开发 实现 项目 代码 任务 技能 推荐 简单 直接 搜索 查询 这里 里面 今天 什么 有哪些'
    + ' 分析 处理 支持 提供 默认 完成 根据 进行 方法 说明 告诉 结果 通过 判断 检查 是否 可以 名称 相关'
    + ' 适用 场景 专用 包含 例如 指定 输入 自动 以及 这些 之前 需要 使用 时使 触发 问题 要求 请使用'
    + ' the this that use using with and for from please create change show file files skill skills test run'
    + ' read write edit help generate make add update remove open tool tools when task app js txt src only'
    + ' is an or of in how from to my me at as check no do it on are be by so md json ok can your please readme'
    + ' about into what how should list find current project get data new code name line lines return'
).split(' '));

/** @const {Array} Small bilingual vocabulary for intents that can be expressed in either language. */
const ALIASES = [
    [/单元测试|单测|\b(?:junit\d*|mockito)\b/u, 'unit junit mockito'],
    [/代码审查|审查代码|评审代码|代码评审|\bcode review\b/u, 'review'],
    [/生成.{0,5}(?:图片|图像|插画)|文生图|画一张|绘制.{0,5}图/u, 'image images'],
    [/飞书文档|飞书.{0,6}云文档/u, 'lark doc'],
    [/飞书.{0,6}(?:日历|日程)/u, 'lark calendar'],
    [/飞书.{0,6}(?:多维表格|数据表)/u, 'lark base'],
    [/飞书.{0,6}(?:电子表格|表格)/u, 'lark sheets'],
    [/飞书.{0,6}(?:消息|群聊)/u, 'lark im'],
    [/幻灯片|演示文稿|\bpptx?\b/u, 'ppt pptx'],
    [/电子表格|\bxlsx\b/u, 'excel'],
    [/思维导图|数据可视化/u, 'visualize'],
];

/**
 * Use only this turn's user text, ignoring IDE envelopes and pasted context.
 * @param {Object} request Incoming Agent request.
 * @return {string} Plain user query.
 */
export function userQuery(request) {
    const pieces = Array.isArray(request.input) ? request.input : [];
    const fallback = pieces.filter(p => p?.type === 'text').map(p => p.text).join('\n');
    const raw = String(request.text || fallback || '').split('<comate_context>', 1)[0];
    const wrapped = raw.match(/<user-query>([\s\S]*?)<\/user-query>/i);
    const text = wrapped ? wrapped[1] : raw.replace(/<query_extension>[\s\S]*?<\/query_extension>/gi, '');
    return text.trim();
}

/**
 * Normalize case and full-width punctuation without altering the original descriptor.
 * @param {string} input Text.
 * @return {string} Normalized text.
 */
function normalize(input) {
    return String(input || '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * English identifiers and overlapping Han n-grams. Stopwords break Chinese phrases.
 * @param {string} text Normalized string.
 * @return {string[]} Terms in source order.
 */
function tokenize(text) {
    const result = [];
    const cleaned = text
        .replace(/帮我|给我|一下|现在|请你|这个|那个|怎么|如何|是不是|有没有|可以|需要|一个|一张|一篇|一份/gu, ' ')
        .replace(/不要|无需|仅限|调用工具|执行|其他|内置|操作|输出|请只|只用|只读|仅用|回答|工具调用/gu, ' ');
    for (const match of cleaned.matchAll(/[a-z][a-z0-9]*(?:\+\+|#)?|\p{Script=Han}+/gu)) {
        const word = match[0];
        if (/^[a-z]/.test(word)) {
            if (word.length >= 2 && !STOP.has(word)) {
                result.push(word);
            }
            continue;
        }
        const chars = Array.from(word);
        for (let i = 0; i + 1 < chars.length; i++) {
            for (let size = 2; size <= Math.min(4, chars.length - i); size++) {
                const term = chars.slice(i, i + size).join('');
                if (!STOP.has(term)) {
                    result.push(term);
                }
            }
        }
    }
    return result;
}

/**
 * Extract optional metadata keywords and tags.
 * @param {Object} item Skill descriptor.
 * @return {string} Extra search terms, never instruction text.
 */
function keywords(item) {
    const fields = [item.keywords, item.tags, item.metadata?.keywords, item.metadata?.tags];
    return fields.flat().filter(value => typeof value === 'string').join(' ').slice(0, 500);
}

/**
 * Compile the in-memory index. Only store searchable metadata.
 * @param {Object[]} skills Filtered, deduplicated descriptors.
 * @return {Object} Per-field terms and document frequencies.
 */
function buildIndex(skills) {
    const frequency = new Map();
    const documents = skills.map((skill, index) => {
        const name = normalize(skill.name);
        const primary = new Set(tokenize(name + ' ' + normalize(keywords(skill))));
        const description = normalize(skill.description).slice(0, 2500);
        const lead = new Set(tokenize(description.slice(0, 65)));
        const tf = new Map();
        for (const word of tokenize(description)) {
            tf.set(word, (tf.get(word) || 0) + 1);
        }
        for (const word of new Set([...tf.keys(), ...primary])) {
            frequency.set(word, 1 + (frequency.get(word) || 0));
        }
        return {name, primary, lead, tf, index, length: Math.max(tf.size, 1)};
    });
    const average = documents.reduce((sum, doc) => sum + doc.length, 0) / Math.max(1, documents.length);
    return {documents, frequency, average};
}

/**
 * Match a skill name literally, with identifier boundaries.
 * @param {string} text User text.
 * @param {string} name Skill identifier.
 * @return {boolean} True for an explicit mention.
 */
function named(text, name) {
    if (!name || name.length > 200) {
        return false;
    }
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const start = name.includes('-') || text === name ? '(?:^|[^a-z0-9_-])' : '[\\x60/@$]';
    return new RegExp(start + escaped + '(?![a-z0-9_-])', 'u').test(text);
}

/**
 * Weighted BM25 with stronger signals for names, declared tags, and opening phrases.
 * @param {Object} doc Indexed descriptor.
 * @param {Object} query Weighted terms.
 * @param {Object} corpus Current visible catalog.
 * @return {Object} Direct mention and relative weight.
 */
function score(doc, query, corpus) {
    const explicit = named(query.text, doc.name);
    let sum = 0;
    const norm = 1.2 * (0.65 + 0.35 * doc.length / corpus.average);
    let primaryCount = 0;
    for (const [term, weight] of query.terms) {
        const count = doc.tf.get(term) || 0;
        const primary = doc.primary.has(term);
        if (!primary && !count) {
            continue;
        }
        primaryCount += Number(primary);
        const idf = Math.log1p((corpus.documents.length - corpus.frequency.get(term) + 0.5)
            / (corpus.frequency.get(term) + 0.5));
        const bm = count * 2.2 / (count + norm);
        const field = (primary ? 2.8 : 0) + (doc.lead.has(term) ? 0.75 : 0);
        const phrase = /^[a-z]/.test(term) ? 1.5 : Math.max(0.55, term.length - 1.6);
        sum += (bm + field) * (0.6 + idf) * weight * phrase;
    }
    return {explicit, score: sum * (primaryCount > 1 ? 1.3 : 1)};
}

/**
 * Produce a compact, single-line recommendation while retaining path disambiguation.
 * @param {Object} descriptor Original visible skill.
 * @return {Object} Model-facing copy.
 */
function brief(descriptor) {
    const chars = Array.from(String(descriptor.description || '').replace(/\s+/gu, ' ').trim());
    const description = chars.length > 180 ? chars.slice(0, 179).join('') + '…' : chars.join('');
    return {...descriptor, description};
}

/**
 * One cache per provider, keyed by visible metadata, no user text in the cache.
 * @return {Function} Given descriptors and a query, return up to three scored matches.
 */
export function createSkillRanker() {
    let signature;
    let corpus;
    return (skills, input) => {
        const text = normalize(input).slice(0, 4096)
            .replace(/(?:[a-z0-9_./-]+)\.(?:txt|md|js|json|mjs|ts|jsx|tsx|java|go|py|cpp|log|yml|yaml)\b/gu, ' ');
        if (!skills.length || !text) {
            return [];
        }
        const key = JSON.stringify(skills.map(s => [s.name, s.description, keywords(s)]));
        if (signature !== key) {
            corpus = buildIndex(skills);
            signature = key;
        }
        const terms = new Map(tokenize(text).map(w => [w, 1]));
        for (const [pattern, words] of ALIASES) {
            if (pattern.test(text)) {
                for (const word of words.split(' ')) {
                    if (!terms.has(word)) {
                        terms.set(word, 0.7);
                    }
                }
            }
        }
        const query = {terms, text};
        const ranked = corpus.documents.map(doc => ({
            skill: skills[doc.index],
            ...score(doc, query, corpus),
            order: doc.index,
        }));
        ranked.sort((a, b) => Number(b.explicit) - Number(a.explicit) || b.score - a.score || a.order - b.order);
        const best = ranked[0].score;
        const minimum = corpus.documents.length < 30 ? 4 : 11;
        const threshold = Math.max(minimum, best * 0.37);
        const seen = new Set();
        const result = [];
        for (const item of ranked) {
            const weak = !item.explicit && (ranked[0].explicit || item.score < threshold);
            if (result.length === MAX_RECOMMENDATIONS || weak) {
                break;
            }
            if (!seen.has(item.skill.name)) {
                result.push({skill: brief(item.skill), score: item.score});
                seen.add(item.skill.name);
            }
        }
        return result;
    };
}

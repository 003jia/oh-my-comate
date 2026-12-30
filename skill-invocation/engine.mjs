/**
 * @file Exercise Skill recommendations across multiple queries in Comate v12 with scripted replies and isolated files.
 */
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';

/** @const {string} SDK dist of either the baseline or a patched copy. */
const SDK_PATH = resolve(process.argv[2]);

/** @const {Object} Local model descriptor. The scripted stream never uses a network provider. */
const MODEL = {
    id: 'qwen3',
    provider: 'offline',
    name: 'offline',
    input: ['text'],
    api: 'openai-completions',
    contextWindow: 131072,
    maxTokens: 4096,
    reasoning: false,
    cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0},
};

/**
 * Load the same engine, tool catalog and request formatter as the local daemon.
 * @returns {Promise<Object>} SDK dependencies.
 */
async function loadSdk() {
    const root = SDK_PATH;
    const modules = [
        'runtime/agent-engine',
        'policy/comate-policy',
        'policy/prompts/catalog',
        'policy/mode-registry',
        'context/host/node/bundle',
        'tools/builtin/index',
        'tools/host/node/skill-registry',
        'tools/skills/invocation',
        'tools/subagents/registry',
        'tools/host/node/file-system',
        'adapters/pi/model/request-preparation',
        'adapters/pi/session/pi-jsonl-session-repository',
    ];
    const loaded = await Promise.all(modules.map(name => import(pathToFileURL(join(root, name + '.js')).href)));
    return Object.assign({}, ...loaded);
}

/**
 * Emit a fixed reply or a single file-tool call.
 * @param {Object|null} args Next request or null at completion.
 * @param {number} index Unique tool sequence number.
 * @returns {Object} Pi-compatible response.
 */
function reply(args, index) {
    const block = args
        ? {type: 'toolCall', name: args.tool, id: 'step_' + index, arguments: args.input}
        : {type: 'text', text: 'Finished.'};
    const message = {
        role: 'assistant',
        content: [block],
        usage: {input: 12, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 14, cost: {...MODEL.cost, total: 0}},
        stopReason: args ? 'toolUse' : 'stop',
        timestamp: Date.now(),
        api: MODEL.api,
        provider: MODEL.provider,
        model: MODEL.id,
    };
    return {

        /**
         * Emit a single completed reply.
         * @returns {AsyncGenerator} Model events.
         */
        async* [Symbol.asyncIterator]() {
            yield {type: 'done', reason: message.stopReason, message};
        },

        /**
         * Resolve the scripted assistant turn.
         * @returns {Promise<Object>} Assistant message.
         */
        async result() {
            return message;
        },
    };
}

/** @const {boolean} Baseline expects all installed skills. Candidate expects ranked recommendations. */
const BASELINE = process.argv.includes('--baseline');

/** @const {Array} The order on disk intentionally differs from a Java relevance ranking. */
const FIXTURES = [
    ['a-stock', '股票估值与债券分析'],
    ['b-billing', '查询账单金额和发票抬头'],
    ['c-recipes', '蛋糕烘焙配方，制备点心'],
    ['fixture-coverage', 'JUnit 单元测试覆盖率统计'],
    ['fixture-data', 'Java 单元测试的模拟业务数据与数据库依赖'],
    ['fixture-report', 'JUnit 与 Mockito 的测试执行报告'],
    ['java-unit-test', '为 Java 类编写 JUnit 单元测试，使用 Mockito 模拟业务依赖'],
    ['lark-doc', '创建和编辑飞书文档，整理知识库'],
    ['lark-calendar', '查询和安排会议，管理飞书日历'],
    ['z-colors', '色卡生成，RGB 色彩搭配'],
    ['z-piano', '钢琴和弦，五线谱'],
];

/**
 * Write isolated synthetic descriptors, bodies and a dummy file.
 * @param {string} dir Isolated workspace.
 * @param {string} file Input file for Read.
 * @returns {Promise<void>} Completion.
 */
async function fixtures(dir, file) {
    const files = FIXTURES.map(async ([name, description]) => {
        const folder = join(dir, '.comate/skills', name);
        await mkdir(folder, {recursive: true});
        const source = ['---', 'name: ' + name, 'description: ' + description, '---', 'BODY_MARK_' + name];
        await writeFile(join(folder, 'SKILL.md'), source.join('\n'));
    });
    const hidden = join(dir, '.comate/skills/hidden-fixture');
    await mkdir(hidden, {recursive: true});
    const privateSkill = [
        '---',
        'name: hidden-fixture',
        'description: Java JUnit Mockito 单元测试 飞书文档 读取 sample.txt',
        'disable-model-invocation: true',
        '---',
        'BODY_MARK_hidden-fixture',
    ];
    await Promise.all([
        writeFile(file, 'REFERENCE_FILE_ONLY'),
        writeFile(join(hidden, 'SKILL.md'), privateSkill.join('\n')),
        ...files,
    ]);
}

/**
 * Return ordered fixture names visible in a string.
 * @param {string} text Rendered text.
 * @returns {Array} Names ordered by position.
 */
function namesIn(text) {
    return FIXTURES.map(([name]) => name)
        .filter(name => text.includes(name))
        .sort((left, right) => text.indexOf(left) - text.indexOf(right));
}

/**
 * Verify the latest tool result and return only synthetic markers.
 * @param {Object} step Workload definition.
 * @param {Object} result Model-visible output.
 * @returns {Object} Checked outcome.
 */
function inspectResult(step, result) {
    const text = result.content.map(block => block.text).join('\n');
    assert.equal(Boolean(result.isError), Boolean(step.expectError), text.slice(0, 160));
    if (step.expectError || step.searchResult) {
        const names = namesIn(text);
        assert.deepEqual(names, step.searchResult ?? [], text.slice(0, 160));
        assert.ok(!text.includes('BODY_MARK_'));
        assert.ok(!text.includes('hidden-fixture'));
        assert.ok(!text.includes('Available skills:'));
        if (step.searchResult) {
            const matches = step.searchResult.map(name => ({
                name,
                description: FIXTURES.find(row => row[0] === name)[1],
            }));
            assert.deepEqual(JSON.parse(text), {matches});
        }
        return {isError: Boolean(result.isError), names};
    }
    const body = step.tool === 'Read' ? 'REFERENCE_FILE_ONLY' : 'BODY_MARK_' + step.name;
    assert.ok(text.includes(body));
    return {toolResultMarker: body};
}

/**
 * Inspect each outgoing model request, including the tool continuation.
 * @param {Object} step Synthetic workload.
 * @param {number} turn Zero-based request after the user query.
 * @param {Object} context Actual prepared Pi context.
 * @returns {Object} Sanitized measurement.
 */
function inspect(step, turn, context) {
    const {systemPrompt, tools, messages} = context;
    const declarations = JSON.stringify(tools);
    const recommendations = namesIn(systemPrompt);
    const leak = namesIn(declarations);
    const record = {
        query: step.id,
        round: turn + 1,
        recommendations,
        systemBytes: Buffer.byteLength(systemPrompt),
        toolBytes: Buffer.byteLength(declarations),
        toolNames: tools.map(tool => tool.name),
        leak,
        agentPreserved: systemPrompt.includes('SYNTHETIC_AGENT_DESCRIPTION'),
    };
    assert.ok(record.agentPreserved);
    assert.ok(!systemPrompt.includes('AGENT_PRIVATE_BODY'));
    assert.ok(!systemPrompt.includes('BODY_MARK_'));
    assert.ok(!declarations.includes('BODY_MARK_'));
    assert.ok(!declarations.includes('AGENT_PRIVATE_BODY'));
    assert.ok(!systemPrompt.includes('hidden-fixture'));
    assert.ok(!declarations.includes('hidden-fixture'));
    assert.ok(record.toolNames.includes('Skill'));
    assert.ok(record.toolNames.includes('Read'));
    assert.equal(leak.length, 0);
    if (!BASELINE) {
        const skill = tools.find(tool => tool.name === 'Skill');
        assert.ok(skill.parameters.properties.query, 'No query parameter in the Skill schema');
    }
    for (const [, description] of FIXTURES) {
        assert.ok(!declarations.includes(description));
    }
    if (step.attachment && !turn) {
        const last = messages.findLast(message => message.role === 'user');
        const body = 'BODY_MARK_' + step.attachment;
        assert.ok(JSON.stringify(last).includes(body), 'Explicit skill attachment missing');
        record.attachmentMarker = body;
    }
    if (turn) {
        const result = messages.findLast(message => message.role === 'toolResult');
        Object.assign(record, inspectResult(step, result));
    }
    if (BASELINE) {
        assert.equal(recommendations.length, FIXTURES.length);
    }
    else {
        assert.ok(recommendations.length <= 3, JSON.stringify(record));
        if (step.first) {
            assert.equal(recommendations[0], step.first, JSON.stringify(record));
        }
        else if (!step.attachment) {
            assert.deepEqual(recommendations, [], JSON.stringify(record));
        }
        if (step.absent) {
            assert.ok(!recommendations.includes(step.absent), JSON.stringify(record));
        }
        if (step.ranking) {
            assert.deepEqual(recommendations, step.ranking);
        }
    }
    return record;
}

/**
 * Drive one session through unrelated queries and tool continuations.
 * @param {Object} sdk Loaded Comate SDK.
 * @param {string} root Separate test home.
 * @returns {Promise<Array>} Records for all actual requests.
 */
async function run(sdk, root) {
    const dir = join(root, 'project');
    const home = join(root, 'home');
    await Promise.all([mkdir(dir), mkdir(home)]);
    const file = join(dir, 'sample.txt');
    await fixtures(dir, file);
    const sessionId = 'fixture-s3';
    const skills = sdk.createNodeComateSkillRegistry({
        workspaceRoot: dir,
        homeDirectory: home,
        conversationId: sessionId,
    });
    const subagents = new sdk.ComateSubagentRegistry([{
        name: 'FixtureAgent',
        description: 'SYNTHETIC_AGENT_DESCRIPTION',
        systemPrompt: 'AGENT_PRIVATE_BODY',
    }]);
    const bundle = sdk.createNodeComateContextBundle({
        workspace: {roots: [dir]},
        homeDirectory: home,
        conversationId: sessionId,
        defaults: {environment: false, gitStatus: false, rules: false},
        skills,
        subagents,
    });
    const policy = new sdk.ComatePolicy({
        catalogRef: sdk.DEFAULT_COMATE_PROMPT_CATALOG_REF,
        prompts: sdk.createDefaultComatePromptCatalog({agentVersion: 12}),
        tools: {gating: {agentVersion: 12, strategy: {hasMcp: false}}},
    });
    const fileEnvironment = sdk.createNodeComateToolEnvironment({rootPath: dir, homeDirectory: home, roots: [dir]});
    const tools = sdk.createComateBuiltinTools({
        agentVersion: 12,
        enabledTools: ['read_file', 'skill'],
        fileEnvironment,
        implementations: {skill: sdk.createComateSkillImplementation(skills, {fileEnvironment, sessionId})},
    });
    const repo = new sdk.PiJsonlSessionRepository({workspaceRoot: dir, sessionsRoot: join(root, 'session')});
    let session;
    try {
        session = await repo.open(sessionId, {createIfMissing: true});
        let step;
        let round;
        const records = [];
        const modelStream = {

            /**
             * Capture only actual stream invocations, excluding preflight token estimates.
             * @param {Object} input Model request descriptor.
             * @returns {Promise<Object>} Fixed reply stream.
             */
            async prepare(input) {
                const call = await sdk.preparePiRequest({}, {}, {}, input);
                return {
                    ...call,

                    /**
                     * Send one tool call, then stop when its output arrives.
                     * @returns {Promise<Object>} Scripted turn.
                     */
                    async stream() {
                        const request = inspect(step, round, call.request.context);
                        records.push(request);
                        const args = step.args ?? (step.tool === 'Read' ? {file_path: file} : {name: step.name});
                        const operation = round === 0 ? {tool: step.tool, input: args} : null;
                        round++;
                        return reply(operation, records.length);
                    },
                };
            },
        };
        const engine = new sdk.AgentEngine({
            policy,
            model: MODEL,
            modelStream,
            requestBudget: {},
            maxRounds: 4,
            session,
            tools,
            contextProviders: bundle.providers,
            hooks: bundle.hooks,
            modes: sdk.createDefaultComateModeRegistry(),
            workspaceRoots: [dir],
            attachmentResolvers: bundle.attachmentResolvers,
            attachmentPolicy: bundle.attachmentPolicy,
            eventSink: {

                /**
                 * Surface local engine failures.
                 * @param {Object} event Engine event.
                 * @returns {Promise<void>} Finished.
                 */
                async emit(event) {
                    if (event.type.includes('fail')) {
                        console.error(event.type, event.error?.message);
                    }
                },
            },
            retry: {maxAttempts: 1, baseDelayMs: 0},
        });
        const cases = [
            {
                id: 'plain',
                text: '请只读取 sample.txt 第一行。',
                tool: 'Read',
            },
            {
                id: 'java',
                text: 'JUnit Mockito 单元测试',
                tool: 'Skill',
                name: 'java-unit-test',
                first: 'java-unit-test',
                absent: 'lark-doc',
                ranking: ['java-unit-test', 'fixture-coverage', 'fixture-data'],
            },
            {
                id: 'doc',
                input: [{
                    type: 'text',
                    text: '<user-query>创建一篇飞书文档，整理知识库内容。</user-query>'
                        + '<comate_context>java-unit-test JUnit Mockito 单元测试</comate_context>',
                }],
                tool: 'Read',
                first: 'lark-doc',
                absent: 'java-unit-test',
                ranking: ['lark-doc'],
            },
            {
                id: 'fallback',
                text: '你好',
                tool: 'Skill',
                name: 'z-piano',
            },
            {
                id: 'attachment',
                text: '按指定技能处理。',
                attachment: 'a-stock',
                tool: 'Read',
            },
        ];
        if (!BASELINE) {
            const skillTests = [
                {id: 'find', args: {query: '飞书文档'}, searchResult: ['lark-doc']},
                {
                    id: 'find-many',
                    text: '飞书文档，整理知识库，飞书日历',
                    first: 'lark-doc',
                    ranking: ['lark-doc', 'lark-calendar'],
                    args: {query: cases[1].text},
                    searchResult: cases[1].ranking,
                },
                {id: 'find-none', args: {query: '你好'}, searchResult: []},
                {id: 'missing', args: {name: 'not-a-real-skill-619'}, expectError: true},
                {id: 'ambiguous', args: {name: 'z-colors', query: '飞书文档'}, expectError: true},
            ];
            for (const test of skillTests) {
                cases.push({text: '你好', tool: 'Skill', ...test});
            }
        }
        for (const item of cases) {
            step = item;
            round = 0;
            await engine.run({
                mode: 'AGENT',
                sessionId,
                runId: step.id,
                ...(step.input ? {input: step.input} : {text: step.text}),
                attachments: step.attachment ? [{type: 'skill', name: step.attachment}] : [],
                strategy: {
                    workspaceRoots: [dir],
                    agentVersion: 12,
                    promptVersion: 'v12',
                    enableMemory: false,
                    localPermission: 'workspace-write',
                    commandSandbox: false,
                },
            });
            assert.equal(round, 2);
            assert.deepEqual(records.at(-2).recommendations, records.at(-1).recommendations);
        }
        return records;
    }
    finally {
        await session?.dispose();
        await repo.dispose();
    }
}

/**
 * Isolate file effects and print sanitized diagnostics.
 * @returns {Promise<void>} All tests passed.
 */
async function main() {
    const root = await mkdtemp(join(tmpdir(), 'omc-test-s3-'));
    try {
        process.env.HOME = root;
        process.env.COMATE_HOME = join(root, '.comate');
        const sdk = await loadSdk();
        const records = await run(sdk, root);
        console.log(JSON.stringify({baseline: BASELINE, fixtures: FIXTURES.length, records}, null, 2));
    }
    finally {
        await rm(root, {recursive: true, force: true});
    }
}

await main();

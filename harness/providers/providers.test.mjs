import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {test} from 'node:test';
import {createAnthropicProvider, fromAnthropicResponse, toAnthropicMessages} from './anthropic.mjs';
import {createOpenAIProvider, fromOpenAIResponse, toOpenAIMessages} from './openai.mjs';

/** Run a local HTTP responder and clean it up after the test. */
async function serve(t, handler) {
    const server = createServer(handler);
    t.after(() => server.close());
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${server.address().port}`;
}

/** Capture one JSON request and reply with the canned status/body. */
function responder(captured, status, payload) {
    return (request, response) => {
        captured.method = request.method;
        captured.url = request.url;
        captured.headers = request.headers;
        const chunks = [];
        request.on('data', chunk => chunks.push(chunk));
        request.on('end', () => {
            captured.body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            response.writeHead(status, {'content-type': 'application/json'});
            response.end(JSON.stringify(payload));
        });
    };
}

const textBlock = value => ({type: 'text', text: value});
const useBlock = (id, name, input = {}) => ({type: 'tool_use', id, name, input});

const anthropicReply = {
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    content: [
        {type: 'text', text: 'Let me read that.'},
        {type: 'tool_use', id: 'toolu_1', name: 'read', input: {file_path: 'a'}},
    ],
    stop_reason: 'tool_use',
    usage: {input_tokens: 10, output_tokens: 5},
};

const canonicalHistory = [
    {role: 'user', content: 'read a'},
    {role: 'assistant', content: [useBlock('1', 'read', {file_path: 'a'})], stopReason: 'tool_use'},
    {role: 'tool', toolUseId: '1', name: 'read', text: 'page one', isError: false},
    {role: 'tool', toolUseId: '2', name: 'WaitTask', text: 'still running', isError: false},
];

test('anthropic serializes consecutive tool results into one user message', async t => {
    const captured = {};
    const baseUrl = await serve(t, responder(captured, 200, anthropicReply));
    const provider = createAnthropicProvider({apiKey: 'sk-ant-test', model: 'claude-test', baseUrl});
    const reply = await provider.complete({
        system: 'sys',
        messages: canonicalHistory,
        tools: [{name: 'read', description: 'read', inputSchema: {type: 'object', properties: {}}}],
        signal: t.signal,
    });
    assert.equal(captured.method, 'POST');
    assert.equal(captured.url, '/v1/messages');
    assert.equal(captured.headers['x-api-key'], 'sk-ant-test');
    assert.equal(captured.headers['anthropic-version'], '2023-06-01');
    const wire = captured.body;
    assert.equal(wire.model, 'claude-test');
    assert.equal(wire.system, 'sys');
    assert.equal(wire.max_tokens, 8192);
    const roles = wire.messages.map(message => message.role);
    assert.deepEqual(roles, ['user', 'assistant', 'user']);
    const results = wire.messages[2].content;
    assert.equal(results.length, 2);
    assert.deepEqual(results[0], {type: 'tool_result', tool_use_id: '1', content: 'page one', is_error: false});
    assert.deepEqual(results[1], {type: 'tool_result', tool_use_id: '2', content: 'still running', is_error: false});
    assert.deepEqual(wire.tools, [{name: 'read', description: 'read', input_schema: {type: 'object', properties: {}}}]);
    assert.equal(reply.role, 'assistant');
    assert.equal(reply.stopReason, 'tool_use');
    assert.deepEqual(reply.content, [
        {type: 'text', text: 'Let me read that.'},
        {type: 'tool_use', id: 'toolu_1', name: 'read', input: {file_path: 'a'}},
    ]);
});

test('anthropic omits the tools key when no tools are offered', async t => {
    const captured = {};
    const baseUrl = await serve(t, responder(captured, 200, anthropicReply));
    const provider = createAnthropicProvider({apiKey: 'sk-ant-test', model: 'claude-test', baseUrl});
    await provider.complete({system: '', messages: [{role: 'user', content: 'hi'}], tools: [], signal: t.signal});
    assert.equal(Object.hasOwn(captured.body, 'tools'), false);
});

test('anthropic error responses raise with the status and a bounded body', async t => {
    const captured = {};
    const baseUrl = await serve(t, responder(captured, 429, {error: {message: 'slow down'}}));
    const provider = createAnthropicProvider({apiKey: 'sk-ant-secret', model: 'claude-test', baseUrl});
    await assert.rejects(
        provider.complete({system: '', messages: [{role: 'user', content: 'hi'}], tools: [], signal: t.signal}),
        error => {
            assert.match(error.message, /429/);
            assert.match(error.message, /slow down/);
            assert.ok(!error.message.includes('sk-ant-secret'));
            return true;
        },
    );
});

test('toAnthropicMessages passes user and assistant messages through', () => {
    const wire = toAnthropicMessages(canonicalHistory);
    assert.deepEqual(wire[0], {role: 'user', content: 'read a'});
    assert.deepEqual(wire[1], {role: 'assistant', content: [useBlock('1', 'read', {file_path: 'a'})]});
});

test('fromAnthropicResponse defaults a missing stop reason', () => {
    const reply = fromAnthropicResponse({content: [{type: 'text', text: 'hi'}]});
    assert.equal(reply.stopReason, 'end_turn');
    assert.deepEqual(reply.content, [textBlock('hi')]);
});

const openaiReply = {
    id: 'chatcmpl-1',
    choices: [{
        index: 0,
        message: {
            role: 'assistant',
            content: 'Let me read that.',
            tool_calls: [
                {id: 'call_1', type: 'function', function: {name: 'read', arguments: '{"file_path":"a"}'}},
                {id: 'call_2', type: 'function', function: {name: 'WaitTask', arguments: '{"task_id":"t"}'}},
            ],
        },
        finish_reason: 'tool_calls',
    }],
    usage: {prompt_tokens: 10, completion_tokens: 5},
};

test('openai serializes system first and each tool result independently', async t => {
    const captured = {};
    const baseUrl = await serve(t, responder(captured, 200, openaiReply));
    const provider = createOpenAIProvider({apiKey: 'sk-test', model: 'gpt-test', baseUrl});
    const reply = await provider.complete({
        system: 'sys',
        messages: canonicalHistory,
        tools: [{name: 'read', description: 'read', inputSchema: {type: 'object', properties: {}}}],
        signal: t.signal,
    });
    assert.equal(captured.method, 'POST');
    assert.equal(captured.url, '/chat/completions');
    assert.equal(captured.headers.authorization, 'Bearer sk-test');
    const wire = captured.body;
    assert.equal(wire.model, 'gpt-test');
    const roles = wire.messages.map(message => message.role);
    assert.deepEqual(roles, ['system', 'user', 'assistant', 'tool', 'tool']);
    assert.deepEqual(wire.messages[0], {role: 'system', content: 'sys'});
    const assistant = wire.messages[2];
    assert.equal(assistant.content, null);
    assert.deepEqual(assistant.tool_calls, [{
        id: '1', type: 'function', function: {name: 'read', arguments: '{"file_path":"a"}'},
    }]);
    assert.deepEqual(wire.messages[3], {role: 'tool', tool_call_id: '1', content: 'page one'});
    assert.deepEqual(wire.messages[4], {role: 'tool', tool_call_id: '2', content: 'still running'});
    assert.deepEqual(wire.tools, [{
        type: 'function', function: {name: 'read', description: 'read', parameters: {type: 'object', properties: {}}},
    }]);
    assert.equal(reply.stopReason, 'tool_use');
    assert.deepEqual(reply.content, [
        {type: 'text', text: 'Let me read that.'},
        {type: 'tool_use', id: 'call_1', name: 'read', input: {file_path: 'a'}},
        {type: 'tool_use', id: 'call_2', name: 'WaitTask', input: {task_id: 't'}},
    ]);
});

test('openai assistant text survives the round trip when present', async t => {
    const captured = {};
    const baseUrl = await serve(t, responder(captured, 200, openaiReply));
    const provider = createOpenAIProvider({apiKey: 'sk-test', model: 'gpt-test', baseUrl});
    const history = [
        {role: 'user', content: 'go'},
        {role: 'assistant', content: [textBlock('checking'), useBlock('1', 'read', {file_path: 'a'})], stopReason: 'tool_use'},
        {role: 'tool', toolUseId: '1', name: 'read', text: 'page', isError: false},
    ];
    await provider.complete({system: 'sys', messages: history, tools: [], signal: t.signal});
    const assistant = captured.body.messages[2];
    assert.equal(assistant.content, 'checking');
    assert.equal(Object.hasOwn(captured.body, 'tools'), false);
});

test('openai malformed tool arguments reject with the tool name', async t => {
    const broken = {
        choices: [{
            message: {role: 'assistant', content: null, tool_calls: [
                {id: 'call_1', type: 'function', function: {name: 'read', arguments: JSON.stringify({file_path: 'a'}).slice(0, -1)}},
            ]},
            finish_reason: 'tool_calls',
        }],
    };
    const captured = {};
    const baseUrl = await serve(t, responder(captured, 200, broken));
    const provider = createOpenAIProvider({apiKey: 'sk-test', model: 'gpt-test', baseUrl});
    await assert.rejects(
        provider.complete({system: '', messages: [{role: 'user', content: 'hi'}], tools: [], signal: t.signal}),
        /malformed.*read|read.*malformed/i,
    );
});

test('openai error responses raise with the status and never leak the key', async t => {
    const captured = {};
    const baseUrl = await serve(t, responder(captured, 401, {error: {message: 'bad key'}}));
    const provider = createOpenAIProvider({apiKey: 'sk-secret-value', model: 'gpt-test', baseUrl});
    await assert.rejects(
        provider.complete({system: '', messages: [{role: 'user', content: 'hi'}], tools: [], signal: t.signal}),
        error => {
            assert.match(error.message, /401/);
            assert.ok(!error.message.includes('sk-secret-value'));
            return true;
        },
    );
});

test('fromOpenAIResponse maps finish reasons and handles text-only replies', () => {
    const reply = fromOpenAIResponse({choices: [{message: {role: 'assistant', content: 'all done'}, finish_reason: 'stop'}]});
    assert.equal(reply.stopReason, 'end_turn');
    assert.deepEqual(reply.content, [{type: 'text', text: 'all done'}]);
    const truncated = fromOpenAIResponse({choices: [{message: {role: 'assistant', content: ''}, finish_reason: 'length'}]});
    assert.equal(truncated.stopReason, 'max_tokens');
    assert.deepEqual(truncated.content, []);
});

test('toOpenAIMessages drops the system message when empty', () => {
    const wire = toOpenAIMessages('', [{role: 'user', content: 'hi'}]);
    assert.deepEqual(wire, [{role: 'user', content: 'hi'}]);
});

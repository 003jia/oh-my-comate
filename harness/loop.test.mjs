import assert from 'node:assert/strict';
import {test} from 'node:test';
import {runAgentLoop} from './loop.mjs';

const text = value => ({type: 'text', text: value});
const use = (id, name, input = {}) => ({type: 'tool_use', id, name, input});
const reply = (content, stopReason = 'end_turn') => ({role: 'assistant', content, stopReason});

/** Replay canned assistant replies, repeating the last one when exhausted. */
function scripted(replies) {
    let index = 0;
    return {
        name: 'scripted',
        calls: [],
        async complete(request) {
            this.calls.push(request);
            return structuredClone(replies[Math.min(index++, replies.length - 1)]);
        },
    };
}

/** Record executions and reply per tool name; an Error value is thrown. */
function recorder(results = {}) {
    const calls = [];
    const execute = async use => {
        calls.push({id: use.id, name: use.name, input: use.input});
        const outcome = results[use.name] ?? {text: 'ok:' + use.name, isError: false};
        if (outcome instanceof Error) {
            throw outcome;
        }
        return outcome;
    };
    return {calls, execute};
}

test('a tool_use-only reply is executed and fed back until a text-only reply', async () => {
    const provider = scripted([
        reply([use('1', 'read', {file_path: 'a'})], 'tool_use'),
        reply([text('done')]),
    ]);
    const {execute} = recorder();
    const messages = [{role: 'user', content: 'go'}];
    const outcome = await runAgentLoop({provider, system: 'sys', messages, tools: [], execute});
    assert.equal(outcome.stopReason, 'end_turn');
    assert.equal(outcome.rounds, 2);
    assert.deepEqual(messages.map(message => message.role), ['user', 'assistant', 'tool', 'assistant']);
    assert.deepEqual(messages[2], {role: 'tool', toolUseId: '1', name: 'read', text: 'ok:read', isError: false});
    assert.equal(provider.calls[0].system, 'sys');
    assert.equal(provider.calls[0].messages, messages);
});

test('multiple tool uses in one reply execute in order with matching ids', async () => {
    const provider = scripted([
        reply([use('1', 'Alpha', {n: 1}), use('2', 'Beta', {n: 2})], 'tool_use'),
        reply([text('done')]),
    ]);
    const {calls, execute} = recorder();
    const messages = [{role: 'user', content: 'go'}];
    await runAgentLoop({provider, system: '', messages, tools: [], execute});
    assert.deepEqual(calls, [
        {id: '1', name: 'Alpha', input: {n: 1}},
        {id: '2', name: 'Beta', input: {n: 2}},
    ]);
    const results = messages.filter(message => message.role === 'tool');
    assert.deepEqual(results.map(message => [message.toolUseId, message.name]), [['1', 'Alpha'], ['2', 'Beta']]);
});

test('execute errors become error results and the loop continues', async () => {
    const provider = scripted([
        reply([use('1', 'Boom')], 'tool_use'),
        reply([text('recovered')]),
    ]);
    const {execute} = recorder({Boom: new Error('kaput')});
    const messages = [{role: 'user', content: 'go'}];
    const outcome = await runAgentLoop({provider, system: '', messages, tools: [], execute});
    assert.equal(outcome.stopReason, 'end_turn');
    const result = messages.find(message => message.role === 'tool');
    assert.equal(result.isError, true);
    assert.equal(result.text, 'kaput');
});

test('a model that never stops calling tools hits the round limit', async () => {
    const provider = scripted([reply([use('1', 'Alpha')], 'tool_use')]);
    const {execute} = recorder();
    const messages = [{role: 'user', content: 'go'}];
    const outcome = await runAgentLoop({provider, system: '', messages, tools: [], execute, maxRounds: 3});
    assert.equal(outcome.stopReason, 'max_rounds');
    assert.equal(outcome.rounds, 3);
    assert.equal(messages.filter(message => message.role === 'tool').length, 3);
});

test('events stream in assistant/tool_result order', async () => {
    const provider = scripted([
        reply([use('1', 'Alpha')], 'tool_use'),
        reply([text('done')]),
    ]);
    const {execute} = recorder();
    const events = [];
    const messages = [{role: 'user', content: 'go'}];
    await runAgentLoop({provider, system: '', messages, tools: [], execute, onEvent: event => events.push(event.type)});
    assert.deepEqual(events, ['assistant', 'tool_result', 'assistant']);
});

test('provider failures propagate instead of being swallowed', async () => {
    const provider = {
        name: 'scripted',
        async complete() {
            throw new Error('server overloaded');
        },
    };
    const {execute} = recorder();
    const messages = [{role: 'user', content: 'go'}];
    await assert.rejects(runAgentLoop({provider, system: '', messages, tools: [], execute}), /overloaded/);
});

test('a pre-aborted signal stops the loop before the first request', async () => {
    const provider = scripted([reply([text('done')])]);
    const {execute} = recorder();
    const messages = [{role: 'user', content: 'go'}];
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
        runAgentLoop({provider, system: '', messages, tools: [], execute, signal: controller.signal}),
        error => error.name === 'AbortError',
    );
    assert.equal(messages.length, 1);
});

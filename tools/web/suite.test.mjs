import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createWebSuite, parseBing, parseResults} from './suite.mjs';

const ddgPage = `
<div class="result results_links results_links_deep web-result">
  <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fnodejs.org%2Fapi%2F&amp;rut=abc">Node.js <b>API</b></a>
  <a class="result__snippet" href="#">Docs &amp; guides for <b>Node</b>.</a>
</div>
<div class="result results_links results_links_deep web-result">
  <a rel="nofollow" class="result__a" href="https://example.org/other?x=1">Second &quot;hit&quot;</a>
  <a class="result__snippet" href="#">Another snippet.</a>
</div>
<div class="result results_links">
  <a class="result__a" href="//duckduckgo.com/y.js?ad=1">Ad</a>
  <a class="result__snippet" href="#">Buy now</a>
</div>`;

const bingFeed = `<?xml version="1.0" encoding="utf-8" ?>
<rss version="2.0"><channel><title>bing</title>
<item><title>Node.js &amp; releases</title><link>https://nodejs.org/en/blog/</link><description>All about &lt;b&gt;Node&lt;/b&gt;.</description></item>
<item><title>Second hit</title><link>https://example.org/second</link><description></description></item>
<item><title>Bad link</title><link>javascript:alert(1)</link><description>x</description></item>
</channel></rss>`;

const ok = body => async () => ({ok: true, status: 200, text: async () => body});
const status = code => async () => ({ok: false, status: code, statusText: 'Nope'});

test('parseResults unwraps DuckDuckGo redirects, decodes entities, drops ads and respects max', () => {
    const all = parseResults(ddgPage, 10);
    assert.deepEqual(all.map(r => r.url), ['https://nodejs.org/api/', 'https://example.org/other?x=1']);
    assert.equal(all[0].title, 'Node.js API');
    assert.equal(all[0].snippet, 'Docs & guides for Node.');
    assert.equal(all[1].title, 'Second "hit"');
    assert.equal(parseResults(ddgPage, 1).length, 1);
});

test('parseBing reads RSS items, decodes entities, drops non-http links and respects max', () => {
    const all = parseBing(bingFeed, 10);
    assert.deepEqual(all.map(r => r.url), ['https://nodejs.org/en/blog/', 'https://example.org/second']);
    assert.equal(all[0].title, 'Node.js & releases');
    assert.equal(all[0].snippet, 'All about <b>Node</b>.');
    assert.equal(all[1].snippet, '');
    assert.equal(parseBing(bingFeed, 1).length, 1);
});

test('WebSearch tries backends in order and returns numbered results', async () => {
    const seen = [];
    const search = createWebSuite({
        backends: [{name: 'bing', kind: 'rss', url: 'http://first.invalid/s'}, {name: 'ddg', kind: 'html', url: 'http://second.invalid/s'}],
        fetchImpl: async (url, init) => {
            seen.push({url, method: init.method});
            return url.startsWith('http://first.invalid') ? {ok: true, status: 200, text: async () => bingFeed} : status(500)();
        },
    });
    const {text, isError} = await search('WebSearch', {query: ' node api ', max_results: 2}, new AbortController().signal);
    assert.equal(isError, false);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].method, 'GET');
    assert.match(seen[0].url, /q=node\+api/);
    assert.match(seen[0].url, /format=rss/);
    assert.match(text, /1\. Node\.js & releases\n\s+https:\/\/nodejs\.org\/en\/blog\//);
    assert.match(text, /2\. Second hit/);
});

test('WebSearch falls back when the first backend fails or returns nothing', async () => {
    const search = createWebSuite({
        backends: [{name: 'bing', kind: 'rss', url: 'http://first.invalid/s'}, {name: 'ddg', kind: 'html', url: 'http://second.invalid/s'}],
        fetchImpl: async url => url.startsWith('http://first.invalid') ? status(403)() : ok(ddgPage)(),
    });
    const result = await search('WebSearch', {query: 'node'}, new AbortController().signal);
    assert.equal(result.isError, false);
    assert.match(result.text, /https:\/\/nodejs\.org\/api\//);

    const empty = createWebSuite({
        backends: [{name: 'bing', kind: 'rss', url: 'http://first.invalid/s'}],
        fetchImpl: ok('<rss><channel></channel></rss>'),
    });
    assert.match((await empty('WebSearch', {query: 'zzz'}, new AbortController().signal)).text, /Search failed: bing no results/);
});

test('WebSearch reports HTTP errors, validation errors and cancellation', async () => {
    const down = createWebSuite({endpoint: 'http://x.invalid/s', fetchImpl: status(503)});
    const failed = await down('WebSearch', {query: 'x'}, new AbortController().signal);
    assert.equal(failed.isError, true);
    assert.match(failed.text, /custom HTTP 503/);

    const good = createWebSuite({endpoint: 'http://x.invalid/s', fetchImpl: ok(ddgPage)});
    await assert.rejects(good('WebSearch', {query: ''}), /query must be/);
    await assert.rejects(good('WebSearch', {query: 'x', max_results: 11}), /max_results/);
    await assert.rejects(good('Nope', {query: 'x'}), /Unknown web tool/);

    const controller = new AbortController();
    const hanging = createWebSuite({
        endpoint: 'http://x.invalid/s',
        fetchImpl: (url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason))),
    });
    const pending = hanging('WebSearch', {query: 'x'}, controller.signal);
    controller.abort();
    const cancelled = await pending;
    assert.equal(cancelled.isError, true);
    assert.match(cancelled.text, /Cancelled by user/);
});

test('WebSearch respects the overall timeout budget', async () => {
    const slow = createWebSuite({
        endpoint: 'http://x.invalid/s',
        timeoutMs: 20,
        fetchImpl: (url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason))),
    });
    const result = await slow('WebSearch', {query: 'x'}, new AbortController().signal);
    assert.equal(result.isError, true);
    assert.match(result.text, /timed out after 20ms/);
});

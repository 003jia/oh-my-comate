/**
 * WebSearch: one shared implementation for the harness and the MCP server.
 * Every backend is a public HTML/RSS endpoint reached with plain fetch, so no
 * SDK or API key is needed. Backends and the HTTP call are injectable so tests
 * stay offline. Backends are tried in order; the first that yields results wins.
 */
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 '
    + '(KHTML, like Gecko) Chrome/120.0 Safari/537.36 oh-my-comate';
const BACKENDS = [
    {name: 'bing', kind: 'rss', url: 'https://www.bing.com/search'},
    {name: 'duckduckgo', kind: 'html', url: 'https://html.duckduckgo.com/html/'},
];
const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_QUERY_LENGTH = 400;
const MAX_RESULTS = 10;
const MAX_OUTPUT_CHARS = 16_000;

export const tools = [
    {
        name: 'WebSearch',
        description: 'Search the public web for a query. Returns up to max_results hits: title, URL and snippet. '
            + 'Requires network access; nothing is read from or written to the workspace. '
            + 'The query is sent to an external search engine, so never put secrets in it.',
        inputSchema: {
            type: 'object',
            properties: {
                query: {type: 'string', minLength: 1, description: 'What to search for.'},
                max_results: {type: 'integer', minimum: 1, maximum: MAX_RESULTS, description: 'How many results (1-10).'},
            },
            required: ['query'],
            additionalProperties: false,
        },
        annotations: {readOnlyHint: true, openWorldHint: true},
    },
];

const ENTITIES = {amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' '};

function decode(text) {
    return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (match, name) => {
        if (Object.hasOwn(ENTITIES, name)) {
            return ENTITIES[name];
        }
        if (name.startsWith('#x') || name.startsWith('#X')) {
            const code = Number.parseInt(name.slice(2), 16);
            return Number.isFinite(code) ? String.fromCodePoint(code) : match;
        }
        if (name.startsWith('#')) {
            const code = Number.parseInt(name.slice(1), 10);
            return Number.isFinite(code) ? String.fromCodePoint(code) : match;
        }
        return match;
    });
}

function stripTags(html) {
    return decode(html.replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();
}

/** DuckDuckGo wraps targets in a redirect: /l/?uddg=<encoded>&rut=... */
function ddgTarget(href) {
    let url = decode(href.trim());
    try {
        const parsed = new URL(url, 'https://duckduckgo.com');
        const wrapped = parsed.searchParams.get('uddg');
        if (wrapped) {
            url = wrapped;
        }
        else if (parsed.hostname === 'duckduckgo.com' || parsed.hostname.endsWith('.duckduckgo.com')) {
            return null;
        }
        else {
            url = parsed.toString();
        }
    }
    catch {
        return null;
    }
    return /^https?:\/\//i.test(url) ? url : null;
}

/**
 * Parse a Bing RSS (format=rss) result feed into rows. Exported for tests.
 * @param {string} xml Raw response body.
 * @param {number} max Maximum rows to keep.
 * @returns {Array<Object>} {title, url, snippet}.
 */
export function parseBing(xml, max) {
    const results = [];
    for (const match of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
        if (results.length >= max) {
            break;
        }
        const block = match[1];
        const title = stripTags(block.match(/<title>([\s\S]*?)<\/title>/)?.[1] ?? '');
        const url = decode(block.match(/<link>([\s\S]*?)<\/link>/)?.[1]?.trim() ?? '');
        if (!title || !/^https?:\/\//i.test(url)) {
            continue;
        }
        const snippet = stripTags(block.match(/<description>([\s\S]*?)<\/description>/)?.[1] ?? '');
        results.push({title, url, snippet});
    }
    return results;
}

/**
 * Parse a DuckDuckGo HTML result page into rows. Exported for tests.
 * @param {string} html Raw response body.
 * @param {number} max Maximum rows to keep.
 * @returns {Array<Object>} {title, url, snippet}.
 */
export function parseResults(html, max) {
    const results = [];
    const blocks = html.split(/<div class="result results_links\b/).slice(1);
    for (const block of blocks) {
        if (results.length >= max) {
            break;
        }
        const link = /<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/.exec(block);
        if (!link) {
            continue;
        }
        const url = ddgTarget(link[1]);
        if (!url) {
            continue;
        }
        const title = stripTags(link[2]);
        const snippet = /class="result__snippet"[^>]*>([\s\S]*?)<\/a>/.exec(block)?.[1] ?? '';
        results.push({title: title || url, url, snippet: stripTags(snippet)});
    }
    return results;
}

function format(query, results) {
    if (!results.length) {
        return `No results for: ${query}`;
    }
    const lines = [];
    let length = 0;
    for (const [index, {title, url, snippet}] of results.entries()) {
        const row = `${index + 1}. ${title}\n   ${url}${snippet ? `\n   ${snippet}` : ''}`;
        if (length + row.length > MAX_OUTPUT_CHARS) {
            break;
        }
        lines.push(row);
        length += row.length;
    }
    return lines.join('\n');
}

function parse(backend, body, max) {
    return backend.kind === 'rss' ? parseBing(body, max) : parseResults(body, max);
}

function requestFor(backend, query) {
    if (backend.kind === 'rss') {
        const url = new URL(backend.url);
        url.searchParams.set('q', query);
        url.searchParams.set('format', 'rss');
        return {url: url.toString(), init: {method: 'GET', headers: {accept: 'application/rss+xml', 'user-agent': UA}}};
    }
    return {
        url: backend.url,
        init: {
            method: 'POST',
            headers: {'content-type': 'application/x-www-form-urlencoded', accept: 'text/html', 'user-agent': UA},
            body: new URLSearchParams({q: query}),
        },
    };
}

/**
 * Create the WebSearch suite.
 * @param {Object} [options] Test seams; defaults hit the real public backends.
 * @param {Array|string} [options.backends] Backend list, a single endpoint URL, or one backend object.
 * @param {Function} [options.fetchImpl] fetch-compatible (url, init) => Response.
 * @param {number} [options.timeoutMs] Per-request timeout budget shared by all backends.
 * @returns {Function} (name, args, signal) => Promise<{text, isError}>.
 */
export function createWebSuite({backends, endpoint, fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS} = {}) {
    const list = backends
        ? (Array.isArray(backends) ? backends : [backends])
        : endpoint
            ? [{name: 'custom', kind: 'html', url: endpoint}]
            : BACKENDS;
    return async (name, args, signal) => {
        if (name !== 'WebSearch') {
            throw new Error(`Unknown web tool: ${name}`);
        }
        const query = typeof args?.query === 'string' ? args.query.trim() : '';
        if (!query || query.length > MAX_QUERY_LENGTH) {
            throw new Error(`query must be 1-${MAX_QUERY_LENGTH} characters.`);
        }
        const max = args?.max_results ?? 5;
        if (!Number.isSafeInteger(max) || max < 1 || max > MAX_RESULTS) {
            throw new Error(`max_results must be an integer 1-${MAX_RESULTS}.`);
        }
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs);
        const onAbort = () => controller.abort(signal?.reason ?? new Error('Cancelled by user'));
        signal?.addEventListener('abort', onAbort, {once: true});
        const failures = [];
        try {
            try {
                for (const backend of list) {
                    if (controller.signal.aborted) {
                        break;
                    }
                    const {url, init} = requestFor(backend, query);
                    try {
                        const response = await fetchImpl(url, {...init, redirect: 'follow', signal: controller.signal});
                        if (!response.ok) {
                            failures.push(`${backend.name} HTTP ${response.status}`);
                            continue;
                        }
                        const results = parse(backend, await response.text(), max);
                        if (results.length) {
                            return {text: format(query, results), isError: false};
                        }
                        failures.push(`${backend.name} no results`);
                    }
                    catch (error) {
                        if (controller.signal.aborted) {
                            throw error;
                        }
                        failures.push(`${backend.name} ${error?.message ?? String(error)}`);
                    }
                }
                return {text: `Search failed: ${failures.join('; ') || 'no backends'}`, isError: true};
            }
            catch (error) {
                if (!controller.signal.aborted) {
                    throw error;
                }
                const reason = controller.signal.reason;
                return {
                    text: signal?.aborted ? 'Cancelled by user' : reason?.message ?? 'Search timed out',
                    isError: true,
                };
            }
        }
        finally {
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
        }
    };
}

/** @file Per-registry Skill metadata cache. Discovery policy and invoked bodies stay live. */
import {constants} from 'node:fs';
import {access, stat} from 'node:fs/promises';
import {join} from 'node:path';
import {parseNodeSkillDocument} from './skill-document.js';

/** @const {number} Maximum number of concurrent source reads per registry scan. */
const BATCH_SIZE = 12;

/** @const {number} Cap on retained metadata records per workspace. */
const MAX_RECORDS = 4096;

/**
 * Read file identity afresh. Nanosecond ctime includes replacements and permission changes.
 * @param {string} file Absolute path of an SDK-discovered candidate.
 * @return {Promise<string>} Version used for the in-memory metadata comparison.
 */
async function revision(file) {
    const info = await stat(file, {bigint: true});
    if (!info.isFile()) {
        throw new Error('Expected a regular Skill file');
    }
    return [
        info.dev, info.ino, info.mode, info.uid, info.gid, info.size, info.mtimeNs, info.ctimeNs,
    ].join('/');
}

/**
 * Parse the optional sidecar without retaining other properties.
 * @param {string} raw JSON document from disk.
 * @return {string} Full name, when provided.
 */
function readFullName(raw) {
    const value = JSON.parse(raw)?.full_name;
    return typeof value === 'string' ? value : '';
}

/**
 * Isolate parsed metadata from the source body.
 * @param {string} raw Skill markdown.
 * @return {Object} Normalized front matter.
 */
function readMetadata(raw) {
    return structuredClone(parseNodeSkillDocument(raw).metadata);
}

/**
 * Scope the cache to the registry. Original source discovery and all visibility checks run every time.
 * @param {Function} readSource Original SDK file reader.
 * @return {Object} Methods for the two non-invocation reads inside selectFiles.
 */
export function createSkillMetadataCache(readSource) {
    const records = new Map();

    /**
     * Require current read permission even on a cache hit. Never cache a failed or changing read.
     * @param {string} file Absolute document path.
     * @param {Function} parse Metadata-only parser.
     * @return {Promise<Object|string>} Parsed metadata or sidecar name.
     */
    async function read(file, parse) {
        if (process.env.COMATE_SKILL_METADATA_CACHE === '0') {
            records.clear();
            return parse(await readSource(file));
        }
        try {
            const previous = records.get(file);
            const stamp = await revision(file);
            if (previous && previous.stamp === stamp) {
                await access(file, constants.R_OK);
                return previous.value;
            }
            const value = parse(await readSource(file));
            if (await revision(file) !== stamp) {
                throw new Error('Skill metadata changed while reading');
            }
            if (records.size >= MAX_RECORDS) {
                records.delete(records.keys().next().value);
            }
            records.set(file, {stamp, value});
            return value;
        }
        catch (error) {
            records.delete(file);
            throw error;
        }
    }

    /**
     * Read only candidates returned by the SDK, retaining their discovery order.
     * @param {Object} source One discovery result.
     * @param {string} source.directory Skill root.
     * @return {Promise<Object|undefined>} Skip missing, malformed and unreadable skills.
     */
    async function describe(source) {
        try {
            const metadata = await read(join(source.directory, 'SKILL.md'), readMetadata);
            return {source, parsed: {metadata}};
        }
        catch {
            return undefined;
        }
    }

    return {
        /**
         * Bound concurrent work and forget metadata from removed or newly untrusted roots.
         * @param {Array} sources Current discovery results.
         * @return {Promise<Array>} Pairs in source priority order.
         */
        async scan(sources) {
            const active = new Set();
            for (const source of sources) {
                active.add(join(source.directory, 'SKILL.md'));
                active.add(join(source.directory, '.skill-meta.json'));
            }
            for (const file of records.keys()) {
                if (!active.has(file)) {
                    records.delete(file);
                }
            }
            const results = [];
            for (let i = 0; i < sources.length; i += BATCH_SIZE) {
                const batch = await Promise.all(sources.slice(i, i + BATCH_SIZE).map(describe));
                results.push(...batch.filter(Boolean));
            }
            return results;
        },

        /**
         * Match the SDK's empty fallback for missing or malformed sidecars.
         * @param {string} directory Skill root from the registry.
         * @return {Promise<string>} Optional full name.
         */
        async fullName(directory) {
            try {
                return await read(join(directory, '.skill-meta.json'), readFullName);
            }
            catch {
                return '';
            }
        },
    };
}

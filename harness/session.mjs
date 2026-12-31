/** Append-only JSONL session log for auditing and debugging agent runs. */
import {appendFileSync, mkdirSync} from 'node:fs';
import {join} from 'node:path';

/**
 * Create a session log, creating the directory when missing.
 * @param {Object} options Log configuration.
 * @param {string} options.dir Directory holding the log file.
 * @param {string} options.id Session identifier used as the file name.
 * @returns {Object} {path, record}.
 */
export function createSessionLog({dir, id}) {
    mkdirSync(dir, {recursive: true});
    const path = join(dir, `${id}.jsonl`);
    return {
        path,

        /**
         * Append one entry with a millisecond timestamp.
         * @param {Object} entry Entry payload; type field by convention.
         */
        record(entry) {
            appendFileSync(path, JSON.stringify({ts: Date.now(), ...entry}) + '\n');
        },
    };
}

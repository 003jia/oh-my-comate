#!/usr/bin/env node
/**
 * Thin wrapper that exposes the harness CLI as the `omc-harness` command.
 * Loads <repo>/.env (git-ignored) into process.env without overriding values
 * that are already set, so API keys stay out of the shell history.
 */
import {existsSync, readFileSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const envFile = resolve(root, '.env');
if (existsSync(envFile)) {
    for (const line of readFileSync(envFile, 'utf8').split(/\r?\n/)) {
        const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
        if (!match) continue;
        const key = match[1];
        const value = match[2].replace(/^(['"])(.*)\1$/, '$2');
        if (!(key in process.env)) process.env[key] = value;
    }
}

await import('../harness/cli.mjs');

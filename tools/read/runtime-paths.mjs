/** @file Resolve a patched runtime for the optional host and engine tests. */
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

/** @const {string} Same default as build.sh, independent of the caller's working directory. */
const HOME = process.env.READ48_HOME || fileURLToPath(new URL('../../.local/read48/', import.meta.url));

/** @const {string} Use the same SDK that the corresponding agent imports. */
export const SDK = resolve(process.env.READ48_SDK || resolve(HOME, 'agent/node_modules/@comate/agent-sdk/dist'));

/** @const {string} Host project tools live at the root of the SDK's containing agent. */
export const AGENT = resolve(SDK, '../../../..');

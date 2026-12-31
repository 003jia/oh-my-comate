/** @file Local file discovery snapshots. No session state or Skill bodies are shared. */
import {accessSync, constants, realpathSync, statSync, watch} from 'node:fs';
import {join, resolve, sep} from 'node:path';

/** @const {Map<string, Object>} Bounded process-local LRU, never persisted. */
const scopes = new Map();
const MAX_SCOPES = 8;
const MAX_AGE_MS = 30000;
const IDLE_MS = 300000;

/**
 * Resolve an existing path with the same semantics as Comate plugin discovery.
 * @param {string} path User-supplied directory.
 * @return {string} Resolved path or normalized missing path.
 */
function canonical(path) {
    try {
        return realpathSync.native(path);
    }
    catch {
        return resolve(path);
    }
}

/**
 * Read identity and metadata only. Failed reads never share the signature of a readable file.
 * @param {string} path File or directory.
 * @return {string} Stamp, including nanosecond permission and replacement changes.
 */
function stamp(path) {
    try {
        const info = statSync(path, {throwIfNoEntry: false, bigint: true});
        if (!info) {
            return '';
        }
        return [info.dev, info.ino, info.size, info.ctimeNs, info.mtimeNs].join(':');
    }
    catch {
        return 'inaccessible';
    }
}

/**
 * Bound watchers to skill and plugin folders. Missing roots are observed via their own stat,
 * never by installing recursive watchers over the home directory or workspace.
 * @param {Object} options Registry creation options.
 * @return {Object} Concrete watch targets.
 */
function pathsFor(options) {
    const projects = (options.workspaceRoots ?? (options.workspaceRoot ? [options.workspaceRoot] : []))
        .map(root => resolve(root));
    const home = options.homeDirectory;
    const directories = new Set((options.roots || []).map(path => resolve(path)));
    const config = new Set([join(home, '.comate', 'skill.json')]);
    for (const root of new Set([home, ...projects, ...(options.workspaceRoot ? [options.workspaceRoot] : [])])) {
        directories.add(join(root, '.comate', 'skills'));
        directories.add(join(root, '.agents', 'skills'));
        directories.add(join(root, '.comate', 'plugins'));
        config.add(join(root, '.comate', 'plugin.json'));
        config.add(join(root, '.comate', 'plugin-local.json'));
    }
    return {projects, home, directories: [...directories], config: [...config]};
}

/**
 * Direct notifications from a write operation take precedence over delayed OS events.
 * @param {string=} file Absolute target, or no path for unscoped writes.
 */
export function notifySkillWrite(file) {
    const path = file ? resolve(file) : undefined;
    for (const scope of scopes.values()) {
        if (!path || scope.config.includes(path) || scope.files.has(path)
            || scope.directories.some(root => path === root || path.startsWith(root + sep) || root.startsWith(path + sep))) {
            scope.epoch++;
        }
    }
}

/**
 * Close watchers when root directories move, on failure, or on eviction.
 * @param {Object} scope Local snapshot owner.
 */
function stop(scope) {
    for (const handle of scope.handles) {
        handle.close();
    }
    scope.handles.clear();
    scope.active = false;
    scope.epoch++;
}

/**
 * Start watching before discovery. An unavailable watcher always falls back to live discovery.
 * @param {Object} scope Owner.
 */
function start(scope) {
    stop(scope);
    scope.active = true;
    for (const root of scope.directories) {
        try {
            if (root === scope.home || scope.projects.includes(root) || root === sep) {
                throw new Error('Cannot watch an entire project or home as a Skill root');
            }
            if (!statSync(root, {throwIfNoEntry: false})?.isDirectory()) {
                continue;
            }
            const handle = watch(root, {recursive: true, persistent: false}, () => {
                scope.epoch++;
            });
            handle.on('error', () => {
                if (scope.handles.has(handle)) {
                    stop(scope);
                    scope.retryAt = performance.now() + MAX_AGE_MS;
                }
            });
            handle.on('close', () => {
                if (scope.handles.delete(handle)) {
                    scope.active = false;
                    scope.epoch++;
                }
            });
            scope.handles.add(handle);
        }
        catch {
            stop(scope);
            scope.retryAt = performance.now() + MAX_AGE_MS;
            return;
        }
    }
}

/**
 * Reuse only the same workspace/configuration, never a registry or a session scanner.
 * @param {string} key Scope key.
 * @param {Object} paths Resolved roots.
 * @return {Object} Shared scope.
 */
function acquire(key, paths) {
    let scope = scopes.get(key);
    if (!scope) {
        if (scopes.size >= MAX_SCOPES) {
            const first = scopes.keys().next().value;
            const oldest = scopes.get(first);
            clearTimeout(oldest.timer);
            stop(oldest);
            scopes.delete(first);
        }
        scope = {
            ...paths, files: new Set(), handles: new Set(), epoch: 0, active: false, retryAt: 0,
            snapshot: undefined, running: undefined, rootStamp: undefined,
        };
        scope.timer = setTimeout(() => {
            stop(scope);
            scopes.delete(key);
        }, IDLE_MS);
        scope.timer.unref();
    }
    else {
        scopes.delete(key);
        scope.timer.refresh();
    }
    scopes.set(key, scope);
    return scope;
}

/**
 * Check direct edits before the delayed notification arrives. Tool continuations keep only
 * the access check for selected files. Actual loads always re-run the SDK's selection and read.
 * @param {Object} snapshot Directory entries and file stamps from one selection.
 * @param {string} phase SDK phase.
 * @return {boolean} Snapshot can be reused.
 */
function valid(snapshot, phase) {
    if (performance.now() - snapshot.time >= MAX_AGE_MS) {
        return false;
    }
    if (phase !== 'tool_continuation') {
        for (const [path, version] of snapshot.stamps) {
            if (stamp(path) !== version) {
                return false;
            }
        }
    }
    try {
        for (const path of snapshot.readable) {
            accessSync(path, constants.R_OK);
        }
        return true;
    }
    catch {
        return false;
    }
}

/**
 * Rebuild only a dirty snapshot. The existing metadata cache reparses changed files only.
 * @param {Object} scope Current scope.
 * @param {Object} policy Live condition and trust facts.
 * @param {Function} discover SDK selection without session overlays.
 * @return {Promise<Object>} Safe immutable-by-convention list for rendering.
 */
async function rebuild(scope, policy, discover) {
    const epoch = scope.epoch;
    const files = new Set();
    const track = sources => {
        for (const source of sources) {
            files.add(join(source.directory, 'SKILL.md'));
            files.add(join(source.directory, '.skill-meta.json'));
        }
        scope.files = files;
    };
    let stamps;
    const inspect = directory => files.add(join(directory, 'SKILL.md'));
    const rows = await discover({...policy, inspect}, sources => {
        track(sources);
        stamps = new Map([...files].map(path => [path, stamp(path)]));
    });
    const readable = rows.filter(row => !row.disabled).map(row => join(row.directory, 'SKILL.md'));
    return {epoch, signature: policy.signature, rows, stamps, readable, time: performance.now()};
}

/**
 * Re-evaluate policy for each request. The discovery callback consumes exactly the same trust
 * values used to decide cache eligibility. Session-only overlays are applied outside this module.
 * @param {Object} options SDK registry configuration.
 * @param {Function} discover Original SDK selection.
 * @return {Function} List file-backed skills for the requested phase.
 */
export function createWatchedSelection(options, discover) {
    const paths = pathsFor(options);
    const key = JSON.stringify([options.homeDirectory, options.workspaceRoot, paths.projects, options.roots ?? []]);
    return async phase => {
        if (process.env.COMATE_SKILL_WATCH === '0' || process.env.COMATE_SKILL_METADATA_CACHE === '0') {
            return discover();
        }
        const facts = await options.readConditions?.() ?? {};
        const trust = new Map();
        for (const project of paths.projects) {
            const path = canonical(project);
            if (!trust.has(path)) {
                trust.set(path, Boolean(await (options.projectTrust?.(path) ?? true)));
            }
        }
        const signature = JSON.stringify([facts, [...trust]]);
        const policy = {facts, signature, projectTrust: path => trust.get(path) === true};
        const scope = acquire(key, paths);
        const roots = scope.directories.map(stamp).join('|');
        if (roots !== scope.rootStamp || (!scope.active && performance.now() >= scope.retryAt)) {
            scope.rootStamp = roots;
            start(scope);
        }
        if (!scope.active) {
            return discover(policy);
        }
        const config = scope.config.map(stamp).join('|');
        if (scope.configStamp !== config) {
            scope.configStamp = config;
            scope.epoch++;
        }
        for (let attempt = 0; attempt < 3; attempt++) {
            const previous = scope.snapshot;
            if (previous && previous.epoch === scope.epoch && previous.signature === signature
                && valid(previous, phase)) {
                return previous.rows;
            }
            if (!scope.running) {
                scope.running = rebuild(scope, policy, discover).finally(() => {
                    scope.running = undefined;
                });
            }
            const next = await scope.running;
            if (next.epoch === scope.epoch && next.signature === signature && scope.active) {
                scope.snapshot = next;
                return next.rows;
            }
            if (!scope.active) {
                break;
            }
        }
        return discover(policy);
    };
}

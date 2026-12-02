/**
 * Path / environment discovery for the bili-probe plugin.
 *
 * Everything here is read-only.  Nothing guesses silently: each resolver
 * returns { path, source } on success and { path: null, tried: [...] } on
 * failure, so a tool can tell the user WHY it could not find something.
 *
 * @module dsh-bili-probe/lib/paths
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { join, resolve } from 'node:path';

/** Candidate billion-context store directories, most-specific first. */
export function storageDirCandidates(home = homedir()) {
  const out = [];
  if (platform() === 'win32') {
    if (process.env.LOCALAPPDATA) out.push(join(process.env.LOCALAPPDATA, 'state', 'billion-context'));
    out.push(join(home, 'AppData', 'Local', 'state', 'billion-context'));
  }
  if (process.env.XDG_STATE_HOME) out.push(join(process.env.XDG_STATE_HOME, 'billion-context'));
  out.push(join(home, '.local', 'state', 'billion-context'));
  return out;
}

/** Candidate billion-context data directories (the big index.db lives here). */
export function dataDirCandidates(home = homedir()) {
  const out = [];
  if (platform() === 'win32') {
    if (process.env.LOCALAPPDATA) out.push(join(process.env.LOCALAPPDATA, 'share', 'billion-context'));
    out.push(join(home, 'AppData', 'Local', 'share', 'billion-context'));
  }
  if (process.env.XDG_DATA_HOME) out.push(join(process.env.XDG_DATA_HOME, 'billion-context'));
  out.push(join(home, '.local', 'share', 'billion-context'));
  return out;
}

/**
 * The user-facing bili config file (NOT the kernel, NOT the store).
 *
 * billion-context resolves this via its own config layer, which on this host
 * lands in `~/.config/billion-context/billion-context.json` — NOT in
 * `%APPDATA%`.  Guessing `%APPDATA%` first returns a path that never exists and
 * makes `bili_doctor` report `exists=false` on a perfectly configured host.
 * So: return the FIRST candidate that exists, and only fall back to the
 * preferred location when none do.
 *
 * @returns {string} absolute path (may not exist)
 * @returns {{path: string|null, tried: string[]}} via biliConfigCandidates
 */
export function biliConfigCandidates(home = homedir()) {
  const out = [];
  out.push(join(home, '.config', 'billion-context', 'billion-context.json'));
  if (process.env.XDG_CONFIG_HOME) out.push(join(process.env.XDG_CONFIG_HOME, 'billion-context', 'billion-context.json'));
  if (platform() === 'win32' && process.env.APPDATA) out.push(join(process.env.APPDATA, 'billion-context', 'billion-context.json'));
  if (process.env.LOCALAPPDATA) out.push(join(process.env.LOCALAPPDATA, 'billion-context', 'billion-context.json'));
  return out;
}

/** First existing candidate, else the preferred default. */
export function biliConfigPath(home = homedir()) {
  for (const p of biliConfigCandidates(home)) {
    if (existsSync(p)) return p;
  }
  return biliConfigCandidates(home)[0];
}

/**
 * Locate the bili log file.  It lives next to the store dir.
 * @returns {{path: string|null, tried: string[]}}
 */
export function findLog(explicit) {
  if (explicit) {
    return existsSync(explicit) ? { path: explicit, tried: [] } : { path: null, tried: [explicit] };
  }
  const tried = [];
  for (const dir of storageDirCandidates()) {
    for (const fn of ['bili.log', 'bili.log.1']) {
      const p = join(dir, fn);
      tried.push(p);
      if (existsSync(p)) return { path: p, tried };
    }
  }
  return { path: null, tried };
}

/**
 * Locate the sessions directory holding index.db.
 * @returns {{path: string|null, tried: string[]}}
 */
export function findStore(explicit) {
  if (explicit) {
    // Accept either the data dir (~/.local/share/billion-context) or the
    // sessions dir itself; callers pass whatever they scraped off disk.
    const direct = explicit;
    const nested = join(explicit, 'sessions');
    if (existsSync(join(direct, 'index.db'))) return { path: direct, tried: [] };
    if (existsSync(join(nested, 'index.db'))) return { path: nested, tried: [] };
    return { path: null, tried: [direct, nested] };
  }
  const tried = [];
  for (const dir of dataDirCandidates()) {
    const p = join(dir, 'sessions');
    tried.push(p);
    if (existsSync(join(p, 'index.db'))) return { path: p, tried };
  }
  return { path: null, tried };
}

/** The index.db itself, resolved through findStore. */
export function findStoreDb(explicit) {
  const s = findStore(explicit);
  return { path: s.path ? join(s.path, 'index.db') : null, tried: s.tried };
}

/**
 * Find billion-context's installed kernel files.
 *
 * A profile keeps deps in `<home>/.dsh/profiles/<name>/node_modules/
 * billion-context/dist/`.  We enumerate profiles rather than assuming
 * "desktop", because this plugin has to work on the web profile too.
 *
 * @returns {{profile: string, root: string, files: {rel: string, path: string, size: number}[]}[]}
 */
export function findKernels(home = homedir()) {
  const profilesDir = join(home, '.dsh', 'profiles');
  if (!existsSync(profilesDir)) return [];
  const out = [];
  let names = [];
  try {
    names = readdirSync(profilesDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return [];
  }
  for (const profile of names) {
    const root = join(profilesDir, profile, 'node_modules', 'billion-context');
    const dist = join(root, 'dist');
    if (!existsSync(dist)) continue;
    const files = [];
    for (const rel of [
      'dist/index.js',
      'dist/agent/dsh-native.js',
      'dist/agent/omp-native.js',
      'dist/agent/opencode-native.js',
      'dist/agent/opencode.js',
      'dist/agent/pi-native.js',
    ]) {
      const p = join(root, rel);
      if (!existsSync(p)) continue;
      try {
        files.push({ rel, path: p, size: statSync(p).size });
      } catch {
        /* unreadable, skip */
      }
    }
    if (files.length === 0) continue;
    let version = '?';
    try {
      version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version ?? '?';
    } catch {
      /* keep '?' */
    }
    out.push({ profile, root, version, files });
  }
  return out;
}

/** Size of a file, or 0 when it cannot be stat'd. */
export function sizeOf(p) {
  try {
    return statSync(p).size;
  } catch {
    return 0;
  }
}

/** Resolve a possibly-relative user path against a base dir. */
export function resolveUserPath(p, base) {
  if (!p) return p;
  return /^([a-zA-Z]:[\\/]|[\\/]|~)/.test(p) ? resolve(p.replace(/^~/, homedir())) : resolve(base ?? process.cwd(), p);
}

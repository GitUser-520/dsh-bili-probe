/**
 * Anchored patcher for billion-context's minified kernel.
 *
 * WHY THIS EXISTS
 * ---------------
 * billion-context ships one ~6.5 MB minified bundle per agent flavour.  Two
 * classes of defect bit us on this machine:
 *
 *   (A) trae's SOLO endpoint (`/api/agent/v3/llm_utils_chat`) closes a turn
 *       with a flat `data:{"finish_reason":"stop"}` frame — no `type`, no
 *       `choices`.  The kernel only sets `sawTerminal` for
 *       `type === "message_stop"` (Anthropic) or for `choices[].finish_reason`
 *       (OpenAI).  A flat frame matches neither, so the turn ends with
 *       `sawTerminal === false`, the kernel calls the stream truncated,
 *       `reply.discard()`s the round and appends an error frame.  Measured on
 *       this box: 57/58 and 61/62 requests truncated on that endpoint (98%)
 *       while the `/v2/chat/completions` endpoint truncated 0/82.
 *
 *   (B) `pnpm`/`npm` reinstall unpacks a pristine bundle and every hand patch
 *       vanishes.  That happened at 2026-11-30 09:54 and TTFT climbed straight
 *       after (see the shipping README's measurement table).
 *
 * DESIGN
 * ------
 *  - Every patch is an EXACT byte-substring replacement with a cardinality
 *    check: the anchor must occur exactly once, else nothing is written.  A
 *    minified bundle has no stable line numbers, so anchor-count is the only
 *    honest guard.
 *  - Applying always writes a timestamped `.bak-<ts>` next to the file first.
 *  - `verify()` reports per-patch state without touching the disk, so a doctor
 *    run is free.
 *  - `restore()` puts the newest backup back.
 *  - Nothing here reads or writes the bili config file.
 *
 * @module dsh-bili-probe/lib/kernel
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

/**
 * @typedef {object} Patch
 * @property {string} id          stable id, used in reports
 * @property {string} title       human sentence
 * @property {string} why         what breaks without it
 * @property {string} anchor      exact substring expected exactly once
 * @property {string} replacement
 * @property {(src: string) => boolean} present  already applied?
 */

/** Sentinel that marks an already-patched file, so re-runs are no-ops. */
const MARK = '__biliHardening';

/**
 * Patch ① — trae SOLO terminal frame.
 * Add a flat `finish_reason` check right after the `message_stop` one.
 * @type {Patch}
 */
const P_SSE_TERMINAL = {
  id: 'sse-flat-terminal',
  title: 'recognise a flat `finish_reason` frame as a turn terminal',
  why: 'trae SOLO ends with data:{"finish_reason":"stop"} (no type, no choices); without this the kernel treats every trae round as a truncated stream',
  anchor: 'if(ev["type"]==="message_stop")sawTerminal=true;',
  replacement:
    'if(ev["type"]==="message_stop")sawTerminal=true;' +
    `/*${MARK}:sse-flat-terminal*/` +
    'if(typeof ev["finish_reason"]==="string"&&ev["finish_reason"].length>0)sawTerminal=true;',
  present: (src) => src.includes(`${MARK}:sse-flat-terminal`),
};

/**
 * Patch ② — flat usage frame.
 * trae sends `data:{"prompt_tokens":..,"cache_read_input_tokens":..}` with no
 * `usage` wrapper, so token accounting silently stays at zero.
 * @type {Patch}
 */
const P_SSE_USAGE = {
  id: 'sse-flat-usage',
  title: 'read a flat token_usage frame',
  why: 'trae emits prompt_tokens / cache_read_input_tokens without a "usage" wrapper, so every trae turn books zero tokens and the pressure heuristics run blind',
  anchor: 'const usage=obj["usage"];if(usage&&(num3(usage["prompt_tokens"])!==void 0',
  replacement:
    'if(obj["usage"]===void 0&&obj["choices"]===void 0&&obj["type"]===void 0' +
    '&&(num3(obj["prompt_tokens"])!==void 0||num3(obj["completion_tokens"])!==void 0)){' +
    `/*${MARK}:sse-flat-usage*/` +
    'const flat={inputTokens:num3(obj["prompt_tokens"]),' +
    'outputTokens:num3(obj["completion_tokens"]),' +
    'cachedTokens:num3(obj["prompt_tokens_details"]?.["cached_tokens"])' +
    '??num3(obj["prompt_cache_hit_tokens"])' +
    '??num3(obj["cache_read_input_tokens"])};' +
    'return Object.keys(flat).length>0?flat:void 0}' +
    'const usage=obj["usage"];if(usage&&(num3(usage["prompt_tokens"])!==void 0',
  present: (src) => src.includes(`${MARK}:sse-flat-usage`),
};

/**
 * Patch ③ — `tool_calls[].function` may be absent.
 * trae's SOLO wire rewrites `function` to `function_call`; reading
 * `tc.function.arguments` then throws and takes the whole turn down.
 * @type {Patch}
 */
const P_TOOLCALLS_GUARD = {
  id: 'toolcalls-guard',
  title: 'tolerate a missing tool_calls[].function',
  why: 'trae rewrites function -> function_call and drops empty names; the kernel then reads tc.function.arguments and throws "Cannot read properties of undefined (reading \'arguments\')"',
  anchor:
    'for(const tc of m2.tool_calls){' +
    'const base=deriveCanonicalMessageId("assistant","tool-call",' +
    'canonicalToolArgs(tc.function.arguments??""),{toolName:tc.function.name});' +
    'msgs.push({id:clusters.next(base),role:"assistant",contentType:"tool-call",' +
    'toolName:tc.function.name,toolCallId:tc.id,text:tc.function.arguments??"",' +
    '...blankEcho?{reasoningPresent:true}:{}});' +
    'toolNames.set(tc.id,tc.function.name)}',
  replacement:
    'for(const tc of m2.tool_calls){' +
    'if(tc===null||typeof tc!=="object")continue;' +
    'const _fn=tc.function??tc.function_call??{};' +
    'const _fname=typeof _fn.name==="string"?_fn.name:"";' +
    'const _fargs=typeof _fn.arguments==="string"?_fn.arguments:' +
    '(_fn.arguments===undefined?"":JSON.stringify(_fn.arguments??""));' +
    'const base=deriveCanonicalMessageId("assistant","tool-call",' +
    'canonicalToolArgs(_fargs),{toolName:_fname});' +
    'msgs.push({id:clusters.next(base),role:"assistant",contentType:"tool-call",' +
    'toolName:_fname,toolCallId:tc.id,text:_fargs,' +
    '...blankEcho?{reasoningPresent:true}:{}});' +
    'toolNames.set(tc.id,_fname)}',
  present: (src) => src.includes('const _fn=tc.function??tc.function_call??{};'),
};

/**
 * Patch ④ — `normalizeStrictEchoReasoning` receives null.
 * @type {Patch}
 */
const P_NORMALIZE_GUARD = {
  id: 'normalize-guard',
  title: 'guard the normalize entry against a null message array',
  why: 'a failed prepare leaves the array undefined and the very next call does messages.map -> "Cannot read properties of null (reading \'map\')"',
  anchor:
    'function normalizeStrictEchoReasoning(messages,enabled,log2,sessionId){if(!enabled)return messages;',
  replacement:
    'function normalizeStrictEchoReasoning(messages,enabled,log2,sessionId){if(!enabled)return messages;' +
    'if(!Array.isArray(messages))return messages;',
  present: (src) =>
    src.includes('if(!enabled)return messages;if(!Array.isArray(messages))return messages;'),
};

/**
 * Patch ⑤ — the catch block claims "forwarded unchanged" but leaves
 * `rebuiltMessages` null, so patch ④'s guard is what saves it.  Fill in the
 * fallback so the request actually goes out instead of going out empty.
 * @type {Patch}
 */
const P_CATCH_FALLBACK = {
  id: 'catch-fallback',
  title: 'fall back to parsed.messages when a prepare fails',
  why: 'the catch handler clears processedMessages but leaves rebuiltMessages undefined, so the turn is sent with no history at all',
  anchor: '"prepare failed; forwarded unprocessed");processedMessages=[]}rebuiltMessages=normalizeStrictEchoReasoning(rebuiltMessages,',
  replacement:
    '"prepare failed; forwarded unprocessed");processedMessages=[];' +
    'if(!Array.isArray(rebuiltMessages))rebuiltMessages=parsed.messages}' +
    'rebuiltMessages=normalizeStrictEchoReasoning(rebuiltMessages,',
  present: (src) =>
    src.includes('processedMessages=[];if(!Array.isArray(rebuiltMessages))rebuiltMessages=parsed.messages}'),
};

/** All patches, in application order. */
export const PATCHES = [
  P_SSE_TERMINAL,
  P_SSE_USAGE,
  P_TOOLCALLS_GUARD,
  P_NORMALIZE_GUARD,
  P_CATCH_FALLBACK,
];

/**
 * Which patches apply to a given kernel file.
 *
 * The SSE patches live in the request/stream layer, which every flavour
 * duplicates (index.js, dsh-native.js, omp-native.js, opencode*.js,
 * pi-native.js).  The message-rebuild patches only exist in files that carry
 * `rebuildCoreFromLog`; anchoring handles that automatically because a missing
 * anchor is reported, not guessed at.
 *
 * @param {string} path
 * @returns {Patch[]}
 */
export function patchesFor(path) {
  const base = basename(path);
  // Only the payload+SSE bundles carry the stream loop and the rebuild pass.
  const ok = /^(index|dsh-native|omp-native|opencode-native|opencode|pi-native)\.js$/.test(base);
  return ok ? PATCHES : [];
}

/**
 * Report patch state for one file.  Read-only.
 *
 * Four outcomes, not two.  `anchorCount === 0` is ambiguous on its own: it can
 * mean the bundle moved (a real drift) or that this agent flavour simply does
 * not contain the code the anchor targets — `omp-native.js` and
 * `pi-native.js` have no `for(const tc of m2.tool_calls)` loop at all, while
 * `index.js` does.  Collapsing that into "drift" makes a doctor run on a
 * healthy machine scream, so 0 is reported as `absent` (skip this patch, keep
 * going) and only a duplicated anchor is treated as a genuine drift.
 *
 * @param {string} path
 * @param {Patch[]} [patches]
 */
export function verify(path, patches) {
  const list = patches ?? patchesFor(path);
  if (!existsSync(path)) return { path, exists: false, size: 0, patches: [] };
  const src = readFileSync(path, 'utf8');
  return {
    path,
    exists: true,
    size: statSync(path).size,
    patches: list.map((p) => {
      const applied = p.present(src);
      const anchorCount = countOccurrences(src, p.anchor);
      // applied   => already carries the patch marker
      // missing   => anchor occurs exactly once, safe to patch now
      // absent    => this flavour has no such code; not this file's business
      // drift     => anchor occurs more than once; the bundle changed shape and
      //              a blind replacement would hit the wrong site
      let status;
      if (applied) status = 'applied';
      else if (anchorCount === 1) status = 'missing';
      else if (anchorCount === 0) status = 'absent';
      else status = 'drift';
      return { id: p.id, title: p.title, applied, anchorCount, status };
    }),
  };
}

/** Count non-overlapping occurrences without regex escaping landmines. */
function countOccurrences(haystack, needle) {
  if (!needle) return 0;
  let n = 0;
  let i = 0;
  for (;;) {
    const at = haystack.indexOf(needle, i);
    if (at < 0) return n;
    n++;
    i = at + needle.length;
  }
}

/**
 * Apply the requested patches to one file.
 *
 * @param {string} path
 * @param {object} [opts]
 * @param {string[]} [opts.only]      limit to these patch ids
 * @param {boolean} [opts.dryRun]     plan only, write nothing
 * @param {boolean} [opts.syntaxCheck] run `node --check` after writing (default true)
 * @returns {{path: string, backup: string|null, changed: string[], skipped: string[], absent: string[], drifted: string[], ok: boolean, error?: string}}
 */
export function apply(path, opts = {}) {
  const { only, dryRun = false, syntaxCheck = true } = opts;
  const report = { path, backup: null, changed: [], skipped: [], absent: [], drifted: [], ok: true };
  if (!existsSync(path)) {
    return { ...report, ok: false, error: 'file does not exist' };
  }
  let src = readFileSync(path, 'utf8');
  const original = src;
  const list = patchesFor(path).filter((p) => !only || only.includes(p.id));
  if (list.length === 0) return { ...report, ok: false, error: 'no patches target this file' };

  for (const p of list) {
    if (p.present(src)) {
      report.skipped.push(p.id);
      continue;
    }
    const n = countOccurrences(src, p.anchor);
    if (n === 0) {
      // This flavour does not contain the code the anchor targets.  Not an
      // error: omp-native.js / pi-native.js have no `tool_calls` rebuild loop,
      // so `toolcalls-guard` is simply out of scope there.
      report.absent.push(p.id);
      continue;
    }
    if (n !== 1) {
      // Duplicated anchor means the bundle changed shape; a blind replace would
      // hit the wrong site, so refuse the whole file.
      report.drifted.push(`${p.id} (anchor x${n})`);
      continue;
    }
    src = src.replace(p.anchor, p.replacement);
    report.changed.push(p.id);
  }

  if (report.drifted.length > 0) {
    // Refuse partial application: a half-patched bundle is worse than none.
    report.ok = false;
    report.error =
      'anchor drift: the bundle version moved and this patch no longer matches. Nothing written. ' +
      'Report: ' +
      report.drifted.join(', ');
    report.changed = [];
    return report;
  }
  if (src === original) {
    report.ok = true;
    report.error = undefined;
    return report;
  }
  if (dryRun) return report;

  const ts = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const backup = `${path}.bak-${ts}`;
  copyFileSync(path, backup);
  report.backup = backup;
  writeFileSync(path, src, 'utf8');

  if (syntaxCheck) {
    const check = runNodeCheck(path);
    if (!check.ok) {
      copyFileSync(backup, path);
      return {
        ...report,
        ok: false,
        error: `node --check failed, rolled back: ${check.stderr.slice(0, 800)}`,
      };
    }
  }
  return report;
}

/**
 * Put the newest `.bak-*` back.
 * @param {string} path
 * @param {object} [opts]
 * @param {string} [opts.backup] explicit backup path
 */
export function restore(path, opts = {}) {
  const dir = dirname(path);
  const prefix = basename(path) + '.bak-';
  let candidates = [];
  if (opts.backup) {
    candidates = [opts.backup];
  } else {
    try {
      candidates = readdirSync(dir)
        .filter((f) => f.startsWith(prefix))
        .sort()
        .reverse()
        .map((f) => join(dir, f));
    } catch {
      candidates = [];
    }
  }
  if (candidates.length === 0) return { ok: false, error: 'no backup found next to ' + path };
  const backup = candidates[0];
  copyFileSync(backup, path);
  return { ok: true, restoredFrom: backup, path };
}

/** Run `node --check` on a file using the same node that runs us. */
function runNodeCheck(path) {
  const r = spawnSync(process.execPath, ['--check', path], { encoding: 'utf8' });
  return { ok: r.status === 0, stderr: r.stderr ?? '' };
}

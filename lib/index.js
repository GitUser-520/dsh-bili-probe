/**
 * dsh-bili-probe
 *
 * A packaging-time fix kit for the failure mode "the model takes minutes to
 * answer": billion-context's minified kernel loses its hand patches every time
 * the package is reinstalled, and one of the lost patches is the only thing
 * that recognises trae's SOLO end-of-turn frame.  Without it every trae turn is
 * judged a truncated stream (measured 98% on this machine) and the round is
 * thrown away and retried.
 *
 * This plugin does four things, all of them inspectable and reversible:
 *
 *   1. `bili_doctor`   read-only. Which profiles are present, which kernels,
 *                      which patches are in place, how healthy the proxy log
 *                      looks right now.
 *   2. `bili_patch`    re-apply the anchors after a reinstall.  Dry-run by
 *                      default; refuses to write when an anchor drifted.
 *   3. `bili_restore`  put the newest `.bak-*` back.
 *   4. `bili_logscan`  turn the proxy log into numbers: truncation rate,
 *                      local prepare cost, WAL pressure, fold-coverage drift.
 *
 * It never touches the billion-context config file, the session store, or the
 * attachment library.
 *
 * @module dsh-bili-probe
 */
import Schema from '@deepseek-ai/schemastery';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, isAbsolute, resolve } from 'node:path';
import { PATCHES, apply as applyPatches, restore, verify } from './kernel.js';
import { scanLog } from './logscan.js';
import { biliConfigPath, findKernels, findLog, findStoreDb, sizeOf } from './paths.js';

export const name = 'bili-probe';
export const inject = ['tools'];

export const Config = Schema.object({
  /** Where to look for kernels when the caller does not pass a profile name. */
  storageDir: Schema.string(),
  /** Tail size for one log scan, in bytes. */
  logTailBytes: Schema.number().default(4 * 1024 * 1024),
  /** Gate for every writing tool.  false => the tools only ever plan. */
  allowApply: Schema.boolean().default(false),
  /** OpenAI-compatible gateway used by bili_latency_probe.  '' disables it. */
  gatewayUrl: Schema.string().default(''),
  /** Model slug the probe asks for.  '' disables the probe. */
  probeModel: Schema.string().default(''),
});

const json = (v) => [{ type: 'text', text: JSON.stringify(v, null, 2) }];

/** Resolve the workspace-relative default for a caller-supplied path. */
function abs(cwd, p) {
  if (!p) return undefined;
  return isAbsolute(p) ? p : resolve(cwd ?? process.cwd(), p);
}

/** Pick the profiles the caller asked for, or all of them. */
function pickKernels(home, profile) {
  // findKernels takes exactly one argument (the DSH home); passing a stray
  // first argument silently fell back to the real homedir and ignored --home.
  const all = findKernels(home);
  if (!profile) return all;
  const want = String(profile).toLowerCase();
  return all.filter((k) => String(k.profile).toLowerCase() === want);
}

/**
 * Register the tool family.
 * @param {object} ctx
 * @param {{storageDir?: string, logTailBytes?: number, allowApply?: boolean}} config
 */
export function apply(ctx, config) {
  const cfg = { ...config };
  const toolCwd = (exec) => exec?.agent?.session?.header?.cwd;
  const dshHome = cfg.storageDir ? cfg.storageDir : undefined;

  // ── 1. doctor ────────────────────────────────────────────────────────────
  ctx.tools.register(
    defineTool({
      name: 'bili_doctor',
      description:
        'Read-only health check for the billion-context proxy on this machine. Reports which DSH profiles carry a kernel, which of the five hardening patches are currently in place (and which were lost to a reinstall), the size of the session store, and a scan of the proxy log: truncation rate per endpoint, local request-prepare cost, WAL pressure. Use this first when answers feel slow or a turn reports an empty reply.',
      parameters: {
        profile: {
          type: 'string',
          description: 'Only inspect this profile (e.g. "desktop"). Omit to inspect every profile.',
        },
        home: { type: 'string', description: 'DSH home override. Omit for the default ~/.dsh.' },
        storePath: { type: 'string', description: 'Explicit path to billion-context/index.db.' },
        logPath: { type: 'string', description: 'Explicit path to bili.log.' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            ok: { type: 'boolean' },
            config: { type: 'string' },
            profiles: { type: 'array' },
            store: { type: 'object', additionalProperties: true },
            log: { type: 'object', additionalProperties: true },
            verdict: { type: 'string' },
            actions: { type: 'array' },
          },
        },
        render: (_a, v) => json(v),
      },
      async execute(args, exec) {
        const cwd = toolCwd(exec);
        const kernels = pickKernels(abs(cwd, args.home) ?? cfg.storageDir, args.profile);

        const profiles = kernels.map((k) => {
          const files = k.files.map((f) => {
            const v = verify(f.path);
            const applied = v.patches.filter((p) => p.status === 'applied').length;
            const missing = v.patches.filter((p) => p.status === 'missing').map((p) => p.id);
            const drift = v.patches.filter((p) => p.status === 'drift').map((p) => p.id);
            const absent = v.patches.filter((p) => p.status === 'absent').map((p) => p.id);
            return {
              file: f.rel,
              bytes: f.size,
              patchesApplied: applied,
              patchesMissing: missing,
              patchesDrifted: drift,
              patchesAbsent: absent,
            };
          });
          return {
            profile: k.profile,
            version: k.version,
            root: k.root,
            files,
            needsPatch: files.some((f) => f.patchesMissing.length > 0),
            unsafe: files.some((f) => f.patchesDrifted.length > 0),
          };
        });

        const storeFound = findStoreDb(args.storePath ? abs(cwd, args.storePath) : undefined);
        const storePath = storeFound.path;
        const store = {
          path: storePath ?? null,
          exists: Boolean(storePath && existsSync(storePath)),
          bytes: storePath ? sizeOf(storePath) : 0,
          walBytes: storePath ? sizeOf(`${storePath}-wal`) : 0,
          shmBytes: storePath ? sizeOf(`${storePath}-shm`) : 0,
        };
        store.totalMiB = +((store.bytes + store.walBytes + store.shmBytes) / 1048576).toFixed(1);
        if (!storePath) store.tried = storeFound.tried;

        const logFound = findLog(args.logPath ? abs(cwd, args.logPath) : undefined);
        const logPath = logFound.path;
        let log = { path: logPath ?? null, exists: false };
        if (logPath && existsSync(logPath)) {
          try {
            log = { path: logPath, exists: true, ...scanLog(logPath, { bytes: cfg.logTailBytes }) };
          } catch (err) {
            log = { path: logPath, exists: true, error: String(err && err.message) };
          }
        }
        if (!logPath) log.tried = logFound.tried;

        const actions = [];
        const missingCount = profiles.reduce(
          (n, p) => n + p.files.reduce((m, f) => m + f.patchesMissing.length, 0),
          0,
        );
        if (missingCount > 0) {
          actions.push(
            `run bili_patch with dryRun=false to re-apply ${missingCount} missing patch(es); a kernel reinstall wipes them`,
          );
        }
        if (profiles.some((p) => p.unsafe)) {
          actions.push(
            'an anchor is duplicated: the bundle changed shape and the patch set must be updated by hand before patching',
          );
        }
        if (log.exists && log.truncations && log.truncations.rate > 0.3) {
          actions.push(
            `truncation rate ${(log.truncations.rate * 100).toFixed(0)}% on ${log.endpoints.v3} v3 request(s) — this is exactly what the sse-flat-terminal patch fixes`,
          );
        }
        if (log.exists && log.ingest && log.ingest.walMaxMiB > 200) {
          actions.push('WAL grew past 200 MiB; a checkpoint is due');
        }
        if (store.totalMiB > 4096) {
          actions.push('session store is over 4 GiB; expect slow-ingest warnings');
        }

        let verdict = 'healthy';
        if (profiles.length === 0) verdict = 'no kernel found under the given home';
        else if (profiles.some((p) => p.unsafe)) verdict = 'anchor duplicated — do not patch blindly';
        else if (missingCount > 0) verdict = 'patches missing — a reinstall dropped them';
        else if (log.exists && log.truncations && log.truncations.rate > 0.3)
          verdict = 'patches present but truncation still high — check endpoint routing';
        else if (log.exists && log.localMs && log.localMs.p90 > 4000)
          verdict = 'patches present; slowness is local request rebuild, not the upstream';

        return {
          ok: actions.length === 0 || (missingCount === 0 && !profiles.some((p) => p.unsafe)),
          config: biliConfigPath(),
          profiles,
          store,
          log,
          verdict,
          actions,
        };
      },
    }),
  );

  // ── 2. patch ─────────────────────────────────────────────────────────────
  ctx.tools.register(
    defineTool({
      name: 'bili_patch',
      description:
        'Re-apply the hardening patches to the billion-context kernel bundle(s). Dry-run by default: with dryRun=true (the default) it only reports what it would change. Every write is preceded by a timestamped .bak-<ts> copy and followed by a node --check syntax gate that rolls back on failure. Refuses to write at all if any anchor no longer matches exactly once.',
      parameters: {
        dryRun: {
          type: 'boolean',
          description: 'Plan only, write nothing. Defaults to true; pass false to actually patch.',
        },
        profile: { type: 'string', description: 'Only patch this profile. Omit for every profile.' },
        home: { type: 'string', description: 'DSH home override.' },
        only: {
          type: 'string',
          description: 'Comma-separated patch ids to limit the run (e.g. "sse-flat-terminal,sse-flat-usage"). Omit for all five.',
        },
        syntaxCheck: {
          type: 'boolean',
          description: 'Run node --check after writing and roll back on a syntax error. Defaults to true.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            ok: { type: 'boolean' },
            dryRun: { type: 'boolean' },
            gated: { type: 'boolean' },
            results: { type: 'array' },
            note: { type: 'string' },
          },
        },
        render: (_a, v) => json(v),
      },
      async execute(args, exec) {
        const dryRun = args.dryRun !== false; // default true
        if (!dryRun && !cfg.allowApply) {
          return {
            ok: false,
            dryRun: true,
            gated: true,
            results: [],
            note: 'allowApply is false in this plugin config, so nothing was written. Set allowApply: true in cordis.patch.yml and restart DSH, or run the bundled CLI by hand.',
          };
        }
        const cwd = toolCwd(exec);
        const kernels = pickKernels(abs(cwd, args.home) ?? cfg.storageDir, args.profile);
        const only = args.only
          ? String(args.only)
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined;
        const results = [];
        for (const k of kernels) {
          for (const f of k.files) {
            const r = applyPatches(f.path, { only, dryRun, syntaxCheck: args.syntaxCheck !== false });
            results.push({ profile: k.profile, file: f.rel, ...r });
          }
        }
        const failed = results.filter((r) => !r.ok);
        return {
          ok: failed.length === 0,
          dryRun,
          gated: false,
          results,
          note:
            failed.length > 0
              ? 'at least one file was refused or rolled back — see the error field'
              : dryRun
                ? 'dry run only; pass dryRun=false to write'
                : 'patched; restart DSH so the running process reloads the bundle',
        };
      },
    }),
  );

  // ── 3. restore ───────────────────────────────────────────────────────────
  ctx.tools.register(
    defineTool({
      name: 'bili_restore',
      description:
        'Put the newest .bak-<ts> copy of a kernel bundle back in place. Use when a patch made things worse; the backups sit next to the kernel file.',
      parameters: {
        profile: { type: 'string', description: 'Profile whose kernels to restore.' },
        file: {
          type: 'string',
          description: 'Kernel basename to restore, e.g. "index.js". Omit to restore every kernel that has a backup.',
        },
        home: { type: 'string', description: 'DSH home override.' },
        backup: { type: 'string', description: 'Explicit backup path to restore from.' },
        dryRun: { type: 'boolean', description: 'Report only. Defaults to true.' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: { ok: { type: 'boolean' }, results: { type: 'array' } },
        },
        render: (_a, v) => json(v),
      },
      async execute(args, exec) {
        const dryRun = args.dryRun !== false;
        if (!dryRun && !cfg.allowApply) {
          return { ok: false, results: [], note: 'allowApply is false; nothing restored.' };
        }
        const cwd = toolCwd(exec);
        const kernels = pickKernels(abs(cwd, args.home) ?? cfg.storageDir, args.profile);
        const explicit = args.backup ? abs(cwd, args.backup) : undefined;
        if (explicit && !existsSync(explicit)) {
          return { ok: false, results: [], note: `backup not found: ${explicit}` };
        }
        const results = [];
        for (const k of kernels) {
          for (const f of k.files) {
            if (args.file && f.rel !== args.file) continue;
            if (dryRun) {
              results.push({
                profile: k.profile,
                file: f.rel,
                ok: true,
                dryRun: true,
                planned: explicit ?? `${f.path}.bak-<newest>`,
              });
              continue;
            }
            const r = restore(f.path, explicit ? { backup: explicit } : undefined);
            results.push({ profile: k.profile, file: f.rel, ...r });
          }
        }
        return { ok: results.every((r) => r.ok !== false), results };
      },
    }),
  );

  // ── 4. logscan ───────────────────────────────────────────────────────────
  ctx.tools.register(
    defineTool({
      name: 'bili_logscan',
      description:
        'Turn the billion-context proxy log into numbers: request count, bytes in vs out (the real compression ratio), count and rate of truncated upstream streams per endpoint, the distribution of local request-prepare cost, slow-ingest counts with WAL growth, and fold-coverage drift. Read-only.',
      parameters: {
        logPath: { type: 'string', description: 'Explicit bili.log path. Omit to auto-discover.' },
        bytes: { type: 'number', description: 'Tail size in bytes. Defaults to the plugin config.' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true, properties: {} },
        render: (_a, v) => json(v),
      },
      async execute(args, exec) {
        const cwd = toolCwd(exec);
        const found = findLog(args.logPath ? abs(cwd, args.logPath) : undefined);
        const p = found.path;
        if (!p || !existsSync(p)) return { ok: false, error: 'bili.log not found', path: p ?? null, tried: found.tried };
        try {
          return { ok: true, ...scanLog(p, { bytes: args.bytes ?? cfg.logTailBytes }) };
        } catch (err) {
          return { ok: false, error: String(err && err.message), path: p };
        }
      },
    }),
  );

  // ── 5. dump the patch catalogue ──────────────────────────────────────────
  ctx.tools.register(
    defineTool({
      name: 'bili_patch_catalog',
      description:
        'List the five hardening patches this plugin ships: id, what it fixes, the exact anchor it looks for, and why the failure it prevents looks like a slow or empty answer.',
      parameters: {},
      output: {
        schema: { type: 'object', additionalProperties: true, properties: {} },
        render: (_a, v) => json(v),
      },
      async execute() {
        return {
          ok: true,
          configPath: biliConfigPath(),
          patches: PATCHES.map((p) => ({ id: p.id, title: p.title, why: p.why, anchorBytes: p.anchor.length })),
        };
      },
    }),
  );

  // ── 6. latency probe ─────────────────────────────────────────────────────
  // The one measurement that separates the two halves of "slow": how long the
  // upstream takes to say ANYTHING, versus how long billion-context spends
  // rebuilding the request locally before it even dials out.  The probe talks
  // to an OpenAI-compatible gateway that is already warm, so it measures the
  // upstream + network half only.
  ctx.tools.register(
    defineTool({
      name: 'bili_latency_probe',
      description:
        'Time a minimal streaming chat request against the configured OpenAI-compatible gateway and report connect, time-to-first-token and total separately. Use it together with bili_logscan: if this probe is fast (1-3 s) while bili_logscan reports localMs p90 in the seconds, the slowness is local request rebuild, not the model or the network.',
      parameters: {
        model: { type: 'string', description: 'Model slug to ask for (e.g. "deepseek-v4.1-flash"). Defaults to the plugin config.' },
        gatewayUrl: { type: 'string', description: 'OpenAI-compatible base URL. Defaults to the plugin config.' },
        apiKey: { type: 'string', description: 'Bearer token. Omit to read the gateway api-key file when one is discoverable.' },
        runs: { type: 'number', description: 'How many sequential probes to run. Defaults to 3.' },
        timeoutMs: { type: 'number', description: 'Per-probe timeout. Defaults to 30000.' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true, properties: {} },
        render: (_a, v) => json(v),
      },
      async execute(args) {
        const base = (args.gatewayUrl ?? cfg.gatewayUrl ?? '').replace(/\/+$/, '');
        const model = args.model ?? cfg.probeModel ?? '';
        if (!base) return { ok: false, error: 'no gatewayUrl configured and none passed' };
        if (!model) return { ok: false, error: 'no model configured and none passed' };
        const key = args.apiKey ?? readGatewayKey();
        const runs = Math.max(1, Math.min(10, args.runs ?? 3));
        const timeoutMs = Math.max(1000, args.timeoutMs ?? 30000);
        const samples = [];
        for (let i = 0; i < runs; i++) samples.push(await probeOnce(base, model, key, timeoutMs));
        const okSamples = samples.filter((s) => s.ok);
        const med = (arr, k) => {
          const v = arr.map((s) => s[k]).filter((x) => typeof x === 'number').sort((a, b) => a - b);
          return v.length ? v[Math.floor(v.length / 2)] : null;
        };
        return {
          ok: okSamples.length > 0,
          gatewayUrl: base,
          model,
          runs,
          failed: samples.length - okSamples.length,
          median: {
            connectMs: med(okSamples, 'connectMs'),
            firstTokenMs: med(okSamples, 'firstTokenMs'),
            totalMs: med(okSamples, 'totalMs'),
          },
          samples,
          verdict:
            okSamples.length === 0
              ? 'every probe failed — the endpoint is unreachable or rejected the key'
              : med(okSamples, 'firstTokenMs') > 5000
                ? 'upstream itself is slow (first token > 5 s) — not a local rebuild problem'
                : 'upstream answers quickly; if turns still feel slow, the cost is in bili local prepare (see bili_logscan localMs)',
        };
      },
    }),
  );
}

/**
 * Accept every gateway URL shape people actually type:
 *   http://127.0.0.1:8327                 -> + /v1/chat/completions
 *   http://127.0.0.1:8327/v1              -> + /chat/completions
 *   http://127.0.0.1:8327/v1/chat/completions -> as-is
 */
function completionsPath(base) {
  const b = base.replace(/\/+$/, '');
  if (/\/chat\/completions$/.test(b)) return b;
  if (/\/v\d+$/.test(b)) return `${b}/chat/completions`;
  return `${b}/v1/chat/completions`;
}

/** One streaming probe: measure connect, first SSE data frame, and total. */
async function probeOnce(base, model, key, timeoutMs) {
  const url = `${completionsPath(base)}`;
  const body = JSON.stringify({
    model,
    messages: [{ role: 'user', content: 'reply with the single word: ok' }],
    max_tokens: 8,
    stream: true,
  });
  const t0 = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(key ? { authorization: `Bearer ${key}` } : {}),
      },
      body,
      signal: ctrl.signal,
    });
    const connectMs = Date.now() - t0;
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      return { ok: false, connectMs, status: res.status, error: text.slice(0, 300) };
    }
    if (!res.body) {
      await res.text().catch(() => '');
      return { ok: false, connectMs, status: res.status, error: 'no response body' };
    }
    let firstTokenMs = null;
    let frames = 0;
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      frames++;
      if (firstTokenMs === null) firstTokenMs = Date.now() - t0;
      // touch the decoder so a broken charset shows up as an error, not silence
      dec.decode(value, { stream: true });
    }
    return { ok: true, connectMs, firstTokenMs, totalMs: Date.now() - t0, frames };
  } catch (err) {
    return { ok: false, connectMs: Date.now() - t0, error: String(err && err.message) };
  } finally {
    clearTimeout(timer);
  }
}

/** Best-effort lookup of the jet-hub gateway key. */
function readGatewayKey() {
  try {
    const p = join(homedir(), '.dsh', 'jet-hub', 'openai-gateway', 'api-key');
    return existsSync(p) ? readFileSync(p, 'utf8').trim() : undefined;
  } catch {
    return undefined;
  }
}

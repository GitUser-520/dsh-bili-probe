/**
 * bili.log analyser.
 *
 * bili writes one line per proxied request:
 *   request: N msgs, inbound=X MiB, outbound=Y KiB, local=Zms
 * plus warnings (`slow-ingest`, `acp-drift`, `slow-session`) and — the reason
 * this module exists — `upstream stream truncated` diagnostics that carry a
 * JSON `diag={...}` blob with the full classification.
 *
 * The log can be hundreds of MB and rotates, so everything here works on a
 * bounded tail read.  No streaming, no regex catastrophes: one linear pass.
 *
 * @module dsh-bili-probe/lib/logscan
 */
import { closeSync, openSync, readSync, statSync } from 'node:fs';

/** Read at most `bytes` from the END of a file. */
export function readTail(path, bytes) {
  const size = statSync(path).size;
  const start = Math.max(0, size - bytes);
  const len = size - start;
  const buf = Buffer.allocUnsafe(len);
  const fd = openSync(path, 'r');
  try {
    readSync(fd, buf, 0, len, start);
  } finally {
    closeSync(fd);
  }
  let text = buf.toString('utf8');
  // If we started mid-line, drop the truncated first line.
  if (start > 0) {
    const nl = text.indexOf('\n');
    text = nl >= 0 ? text.slice(nl + 1) : '';
  }
  return { text, size, start };
}

/** Parse `request: 3298 msgs, inbound=8.80 MiB, outbound=355.6 KiB, local=2135ms` */
const RE_REQUEST = /request:\s*(\d+)\s*msgs,\s*inbound=([\d.]+)\s*(\w+),\s*outbound=([\d.]+)\s*(\w+),\s*local=(\d+)ms/;

/** Parse the session id that precedes a request in the same line group. */
const RE_SESSION = /sess=session-(\w{8})|session-(\w{8})/;

/** `upstream stream truncated (…)` with an inline diag blob.
 *
 * The diag blob is the LAST thing on the line but the logger wraps the whole
 * prefixed message in `[...]`, so a real line ends with `"text/event-stream"}]`.
 * A `\}$`-anchored pattern therefore never matches — `visibleChars` came back
 * null and every truncation was classified `?/?`.  Greedy to the last `}` plus
 * an optional trailing `]` is what the log actually looks like.
 */
const RE_TRUNC = /upstream stream truncated|\[acp-recovery\] upstream cut/i;
const RE_DIAG = /diag=(\{.*\})\s*\]?\s*$/;

/** `classification=no-terminal-seen cause=eof` sit OUTSIDE the diag blob too. */
const RE_CLASS = /classification=([\w-]+)\s+cause=([\w-]+)/;

/** Endpoint signals — which upstream a given request went to. */
const RE_V3 = /\/api\/agent\/v3\/llm_utils_chat/;
const RE_V2 = /\/v2\/chat\/completions/;

/** `[storage] slow-ingest: … took=1480ms, 60.8 MiB WAL` */
const RE_SLOW_INGEST = /slow-ingest:.*?took=(\d+)ms,\s*([\d.]+)\s*MiB WAL/;

/** `[acp-drift] fold coverage mismatch: A/B covered message id(s) … C missing` */
const RE_DRIFT = /fold coverage mismatch:\s*(\d+)\/(\d+)\s*covered message id\(s\).*?(\d+)\s*covered id\(s\) missing/;

const KB = 1024;
const UNITS = { B: 1, BYTES: 1, KB: KB, KIB: KB, MB: KB * KB, MIB: KB * KB, GB: KB ** 3, GIB: KB ** 3 };

function toBytes(v, unit) {
  const mul = UNITS[String(unit).toUpperCase()] ?? 1;
  return Number(v) * mul;
}

/** Streaming quantiles without keeping every sample. */
class Quantiles {
  constructor() {
    this.samples = [];
    this.max = 0;
    this.sum = 0;
    this.n = 0;
  }
  push(x) {
    this.samples.push(x);
    this.n++;
    this.sum += x;
    if (x > this.max) this.max = x;
  }
  get cap() {
    return this.samples.length;
  }
  q(p) {
    if (this.samples.length === 0) return 0;
    const s = [...this.samples].sort((a, b) => a - b);
    const i = Math.min(s.length - 1, Math.max(0, Math.round((s.length - 1) * p)));
    return s[i];
  }
  get mean() {
    return this.n === 0 ? 0 : this.sum / this.n;
  }
}

/**
 * Scan a log tail into a structured report.
 *
 * @param {string} path
 * @param {object} [opts]
 * @param {number} [opts.bytes] tail size
 * @param {string} [opts.endpoint='v3'] which upstream to attribute truncations to
 * @returns {object}
 */
export function scanLog(path, opts = {}) {
  const bytes = opts.bytes ?? 4 * 1024 * 1024;
  const { text, size } = readTail(path, bytes);
  const lines = text.split(/\r?\n/);

  const sessions = new Map();
  const local = new Quantiles();
  const ingestTook = new Quantiles();
  const walSizes = [];
  const truncations = [];
  const drifts = [];
  let currentSession = null;
  let requests = 0;
  let v3 = 0;
  let v2 = 0;
  let inboundTotal = 0;
  let outboundTotal = 0;

  for (const line of lines) {
    const sm = RE_SESSION.exec(line);
    if (sm) currentSession = sm[1] ?? sm[2] ?? null;

    const rm = RE_REQUEST.exec(line);
    if (rm) {
      requests++;
      const msgs = Number(rm[1]);
      const inbound = toBytes(rm[2], rm[3]);
      const outbound = toBytes(rm[4], rm[5]);
      const localMs = Number(rm[6]);
      inboundTotal += inbound;
      outboundTotal += outbound;
      local.push(localMs);
      const key = currentSession ?? '?';
      let s = sessions.get(key);
      if (!s) {
        s = { session: key, requests: 0, v3: 0, v2: 0, truncated: 0, localMedian: 0, inboundMax: 0, outboundMax: 0 };
        sessions.set(key, s);
      }
      s.requests++;
      if (inbound > s.inboundMax) s.inboundMax = inbound;
      if (outbound > s.outboundMax) s.outboundMax = outbound;
      if (msgs > 0) s.msgs = msgs;
      continue;
    }

    if (RE_V3.test(line)) {
      v3++;
      const key = currentSession ?? '?';
      const s = sessions.get(key) ?? sessions.set(key, { session: key, requests: 0, v3: 0, v2: 0, truncated: 0, localMedian: 0, inboundMax: 0, outboundMax: 0 }).get(key);
      s.v3++;
      continue;
    }
    if (RE_V2.test(line)) {
      v2++;
      const key = currentSession ?? '?';
      const s = sessions.get(key) ?? sessions.set(key, { session: key, requests: 0, v3: 0, v2: 0, truncated: 0, localMedian: 0, inboundMax: 0, outboundMax: 0 }).get(key);
      s.v2++;
      continue;
    }

    if (RE_TRUNC.test(line)) {
      const key = currentSession ?? '?';
      let diag = null;
      const dm = RE_DIAG.exec(line);
      if (dm) {
        try {
          diag = JSON.parse(dm[1]);
        } catch {
          diag = null;
        }
      }
      // classification/cause are also written outside the JSON blob; prefer the
      // blob but fall back to the plain fields so an unparseable line still
      // tells us something useful.
      const cm = RE_CLASS.exec(line);
      const rec = {
        session: key,
        cause: diag?.cause ?? cm?.[2] ?? '?',
        classification: diag?.classification ?? cm?.[1] ?? '?',
        events: diag?.events ?? null,
        bytes: diag?.bytes ?? null,
        visibleChars: diag?.visibleChars ?? null,
        retryZeroByteCutSpent: diag?.retryZeroByteCutSpent ?? null,
        upstreamStatus: diag?.upstreamStatus ?? null,
        contentType: diag?.upstreamContentType ?? null,
        diagParsed: Boolean(diag),
      };
      truncations.push(rec);
      const s = sessions.get(key);
      if (s) s.truncated++;
      continue;
    }

    const im = RE_SLOW_INGEST.exec(line);
    if (im) {
      ingestTook.push(Number(im[1]));
      walSizes.push(Number(im[2]));
      continue;
    }

    const dft = RE_DRIFT.exec(line);
    if (dft) {
      drifts.push({ covered: Number(dft[1]), total: Number(dft[2]), missing: Number(dft[3]) });
    }
  }

  for (const s of sessions.values()) {
    // A session talks to ONE upstream, so the endpoint split decides whether
    // its truncation rate is meaningful at all: a v2-only session cannot be
    // blamed for the v3 SSE stall.
    s.truncationRate = s.v3 > 0 ? +(s.truncated / s.v3).toFixed(3) : s.v2 > 0 ? +(s.truncated / s.v2).toFixed(3) : 0;
    s.endpoint = s.v3 > 0 && s.v2 > 0 ? 'mixed' : s.v3 > 0 ? 'v3' : s.v2 > 0 ? 'v2' : '?';
  }

  // Aggregate truncation shape so the report can say WHY the stream died.
  const causes = {};
  for (const t of truncations) {
    const k = `${t.cause}/${t.classification}`;
    causes[k] = (causes[k] ?? 0) + 1;
  }

  // Split truncations by the upstream their session was talking to.  This is
  // the number that matters: v3 streams die, v2 streams do not.
  const byEndpoint = { v3: 0, v2: 0, other: 0 };
  for (const t of truncations) {
    const s = sessions.get(t.session);
    if (s?.endpoint === 'v3') byEndpoint.v3++;
    else if (s?.endpoint === 'v2') byEndpoint.v2++;
    else byEndpoint.other++;
  }
  const unparsed = truncations.filter((t) => !t.diagParsed).length;

  return {
    logPath: path,
    logSize: size,
    tailedBytes: Math.min(bytes, size),
    lines: lines.length,
    requests,
    endpoints: { v3, v2 },
    truncations: {
      count: truncations.length,
      rate: v3 > 0 ? truncations.length / v3 : 0,
      byEndpoint,
      unparsedDiag: unparsed,
      causes,
      samples: truncations.slice(-5),
    },
    localMs: {
      n: local.n,
      p50: local.q(0.5),
      p90: local.q(0.9),
      p99: local.q(0.99),
      max: local.max,
      mean: Math.round(local.mean),
    },
    ingest: {
      count: ingestTook.n,
      n: ingestTook.n,
      p50: ingestTook.q(0.5),
      p90: ingestTook.q(0.9),
      max: ingestTook.max,
      walMaxMiB: walSizes.length ? Math.max(...walSizes) : 0,
      walMedianMiB: walSizes.length ? [...walSizes].sort((a, b) => a - b)[Math.floor(walSizes.length / 2)] : 0,
    },
    drift: {
      count: drifts.length,
      worst: drifts.sort((a, b) => b.missing - a.missing).slice(0, 3),
    },
    inboundMiB: +(inboundTotal / KB / KB).toFixed(1),
    outboundMiB: +(outboundTotal / KB / KB).toFixed(2),
    compressionRatio: outboundTotal > 0 ? +(inboundTotal / outboundTotal).toFixed(1) : 0,
    sessions: [...sessions.values()].sort((a, b) => b.truncated - a.truncated),
  };
}

// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * The two adapters over a route core that `/s111` and `/s104` share: the HTTP streaming adapter ({@link serveStreamRequest})
 * and the in-process one ({@link inProcessBody}). The cores ({@link StreamOutcome} producers) stay per route; what they do
 * with an outcome is the same, so both routes answer a request identically by construction.
 *
 * Loaded lazily with the route modules; no state.
 */

import type { Writable } from 'node:stream';

import type { Res, Req } from './api.js';
import { CurrentsApiError } from './currentsApi.js';
import { TAG, describe, isAbort } from './s100Generation.js';
import { abortError } from './s100Sample.js';
import { S100FileStream, pipeS100Stream } from './s100Writer.js';

/** Idle timeout of the response socket (`res.setTimeout`): no byte moved for this long (generation wait included) drops it. Not a deadline: a slow but steady download is never cut. */
export const S100_RESPONSE_TIMEOUT_MS = 5 * 60_000;

/** The file a route core hands over: an independent reader the caller must consume or destroy, plus what the headers need. */
export interface FileAnswer {
  etag: string;
  fileName: string;
  size: number;
  reader: S100FileStream;
}

/** The outcome of a route core (`runS111` / `runS104`). */
export type StreamOutcome<F extends FileAnswer = FileAnswer> =
  | { kind: 'error'; status: number; body: Record<string, unknown>; retryAfterSec?: number }
  | { kind: 'notModified'; etag: string; fileName: string }
  /** HEAD: the headers of the 200 (nothing generated). */
  | { kind: 'head'; etag: string; fileName: string }
  | ({ kind: 'file' } & F);

/**
 * Answers one HTTP request of a streaming route: 200 with the HDF5 file, 304, or a JSON error. A client that closes
 * before the answer is handed over leaves the queue (the last one aborts the generation); one that closes while
 * streaming destroys only its own reader. The response socket is dropped after {@link S100_RESPONSE_TIMEOUT_MS} of
 * inactivity (an idle timeout, not a deadline). HEAD answers the headers of the 200 without a body.
 * `run` is the route core; it gets the abort signal of this request and throws an `AbortError` when it fires.
 */
export async function serveStreamRequest(
  tag: string,
  req: Req,
  res: Res,
  run: (signal: AbortSignal) => Promise<StreamOutcome>,
): Promise<void> {
  const ac = new AbortController();
  let reader: S100FileStream | undefined;
  let closed = false;
  res.on?.('close', () => {
    closed = true;
    if (reader) reader.destroy();
    else ac.abort();
  });
  res.setTimeout?.(S100_RESPONSE_TIMEOUT_MS, () => res.destroy?.());

  const fail = (): void => {
    res.status(500).json({ error: `${tag} unavailable` });
  };
  let out: StreamOutcome;
  try {
    out = await run(ac.signal);
  } catch (e) {
    if (isAbort(e) && ac.signal.aborted) return; // this client is gone: nothing to send
    console.warn(`${TAG} /${tag} failed: ${describe(e)}`);
    fail();
    return;
  }
  if (out.kind === 'file') reader = out.reader;
  if (out.kind === 'file' && req.method === 'HEAD') {
    // An over-budget plan went through the queue and (the data having changed) made a file: HEAD never sends the body.
    out.reader.destroy();
    out = { kind: 'head', etag: out.etag, fileName: out.fileName };
  }
  if (ac.signal.aborted) {
    reader?.destroy();
    return;
  }

  if (out.kind === 'error') {
    if (out.retryAfterSec !== undefined) res.setHeader?.('Retry-After', String(out.retryAfterSec));
    res.status(out.status).json(out.body);
    return;
  }
  res.setHeader?.('ETag', out.etag);
  // no-transform: a compressing wrapper (`compression`) skips such responses; it does not forward write callbacks when it
  // compresses, which pipeS100Stream's backpressure relies on.
  res.setHeader?.('Cache-Control', 'no-cache, no-transform');
  if (out.kind === 'notModified') {
    // The 304 names the same file as the 200 (body stays empty).
    res.setHeader?.('Content-Disposition', `attachment; filename="${out.fileName}"`);
    res.status(304);
    res.end?.();
    return;
  }
  res.setHeader?.('Content-Type', 'application/x-hdf5');
  res.setHeader?.('Content-Disposition', `attachment; filename="${out.fileName}"`);
  if (out.kind === 'head') {
    // No Content-Length: the size is only known after generating.
    res.status(200);
    res.end?.();
    return;
  }
  res.setHeader?.('Content-Length', String(out.size));
  res.status(200);
  try {
    await pipeS100Stream(out.reader, res as unknown as Writable);
  } catch (e) {
    // The client went away (or the file read failed) mid-body: the connection is the only thing left to drop.
    const code = (e as { code?: unknown } | null)?.code;
    const clientGone =
      closed ||
      ac.signal.aborted ||
      (typeof code === 'string' && ['ECONNRESET', 'EPIPE', 'ERR_STREAM_DESTROYED', 'ERR_STREAM_PREMATURE_CLOSE'].includes(code)) ||
      /destination closed early/.test(e instanceof Error ? e.message : '');
    if (!clientGone) console.warn(`${TAG} /${tag} stream ended early: ${describe(e)}`);
    if (!clientGone && res.headersSent === false) {
      // Nothing was sent yet (the first read failed): a proper 500 instead of a dropped connection.
      for (const h of ['Content-Length', 'Content-Type', 'Content-Disposition', 'ETag']) res.removeHeader?.(h);
      fail();
      return;
    }
    res.destroy?.();
  }
}

// ── In-process adapter ──

/** A number as a plain decimal (no exponent notation), as the query parser requires; non-finite stays `NaN` / `Infinity` (a 400). */
export function plainDecimal(n: number): string {
  const s = String(n); // the shortest string that round-trips: the exponent is expanded exactly, nothing is rounded
  const m = /^(-?)(\d+)(?:\.(\d+))?e([+-]\d+)$/i.exec(s);
  if (!Number.isFinite(n) || !m) return s;
  const digits = m[2] + (m[3] ?? '');
  const point = m[2].length + Number(m[4]); // where the decimal point falls within `digits`
  if (point <= 0) return `${m[1]}0.${'0'.repeat(-point)}${digits}`;
  if (point >= digits.length) return `${m[1]}${digits}${'0'.repeat(point - digits.length)}`;
  return `${m[1]}${digits.slice(0, point)}.${digits.slice(point)}`;
}

/** A number below `min` as a string the query grammar refuses (-1e-13 must not become "0" on the way): the parser's 400. */
export const plainOrBad = (n: number, min: number): string => (n < min ? 'x' : plainDecimal(n));

/** The once-consumable body of an in-process file. */
export interface InProcessBody {
  pipeTo(w: Writable): Promise<void>;
  chunks(): AsyncIterable<Uint8Array>;
  bytes(): Promise<Uint8Array>;
  destroy(): void;
}

/**
 * The outcome of a route core as the in-process caller sees it: an `AbortError` when `signal` aborted meanwhile (whatever
 * the core answered is not for this caller), a `CurrentsApiError` for an error, else the 304 or the file.
 */
export function inProcessOutcome<F extends FileAnswer>(
  out: StreamOutcome<F>,
  signal: AbortSignal | undefined,
): { kind: 'notModified'; etag: string; fileName: string } | ({ kind: 'file' } & F) {
  if (signal?.aborted) {
    if (out.kind === 'file') out.reader.destroy();
    throw abortError();
  }
  if (out.kind === 'error') throw new CurrentsApiError(out.status, JSON.parse(JSON.stringify(out.body)));
  if (out.kind === 'head') throw new Error('unreachable: headOnly is not set here');
  return out;
}

/** The body of an in-process file of route `tag`: consumed at most once (`bytes()`, `pipeTo()` or `chunks()`), `destroy()` releases it unread; a caller abort ends it with an `AbortError`. */
export function inProcessBody(tag: string, file: FileAnswer, signal: AbortSignal | undefined): InProcessBody {
  const reader = file.reader;
  // Aborted after the queue handed the file over but before this adapter resumed: nobody wants it.
  if (signal?.aborted) {
    reader.destroy();
    throw abortError();
  }
  let used = false;
  // A caller abort ends the body with an AbortError (never a quiet end that looks like a whole file).
  const onAbort = (): void => (reader.abort ? reader.abort(abortError()) : reader.destroy());
  const done = (): void => signal?.removeEventListener('abort', onAbort);
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) onAbort();
  // The listener also goes when the reader ends on its own (the stall guard, a failed read): nothing keeps it alive.
  void reader.terminated?.then(done);
  const take = (): S100FileStream => {
    if (signal?.aborted) throw abortError();
    if (used) throw new Error(`the ${tag} body was already consumed or destroyed`);
    used = true;
    return reader;
  };
  return {
    async pipeTo(w: Writable): Promise<void> {
      const r = take();
      try {
        await pipeS100Stream(r, w, signal);
      } finally {
        done();
      }
    },
    chunks(): AsyncIterable<Uint8Array> {
      const r = take();
      const it = r[Symbol.asyncIterator]();
      let total = 0;
      // A hand-written iterator (not an async generator) so that return() without any next() still releases the file.
      const close = (): void => {
        r.destroy();
        done();
      };
      return {
        [Symbol.asyncIterator]: () => ({
          next: async (): Promise<IteratorResult<Uint8Array>> => {
            try {
              const x = await it.next();
              if (!x.done) {
                total += x.value.length;
                return x;
              }
              if (signal?.aborted && total < file.size) throw abortError();
              if (total < file.size) throw new Error(`${tag} file is shorter than announced`);
              done();
              return x;
            } catch (e) {
              close();
              throw e;
            }
          },
          return: async (): Promise<IteratorResult<Uint8Array>> => {
            close();
            return { done: true, value: undefined };
          },
        }),
      };
    },
    async bytes(): Promise<Uint8Array> {
      const r = take();
      try {
        const readAll = (r as { readAll?: () => Promise<Uint8Array> }).readAll;
        if (typeof readAll === 'function') return await readAll.call(r); // one exact-size array, large reads
        const bytes = new Uint8Array(file.size);
        let at = 0;
        for await (const c of r) {
          if (at + c.length > bytes.length) throw new Error(`${tag} file is longer than announced`);
          bytes.set(c, at);
          at += c.length;
        }
        if (at !== bytes.length) throw new Error(`${tag} file is shorter than announced`);
        return bytes;
      } finally {
        r.destroy();
        done();
      }
    },
    destroy(): void {
      used = true;
      reader.destroy();
      done();
    },
  };
}

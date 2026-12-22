// SSE 传输适配层：同一套事件流逻辑同时服务于 Node Fastify（reply.hijack）与 Cloudflare Workers（Web ReadableStream）。
import type { FastifyReply } from 'fastify';
import { ApiError } from '../errors.js';

export interface SseWriter {
  writeRaw(chunk: string): void;
  close(): void;
  onClose(fn: () => void): void;
  readonly isClosed: boolean;
}

export type SseSetup = (writer: SseWriter) => void;

export function attachFastifySse(reply: FastifyReply, setup: SseSetup, extraHeaders: Record<string, string> = {}) {
  reply.hijack();
  const res = reply.raw;
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  let closed = false;
  const closeListeners = new Set<() => void>();
  const fireClose = () => {
    if (closed) return;
    closed = true;
    for (const fn of closeListeners) {
      try {
        fn();
      } catch {
        /* ignore */
      }
    }
    closeListeners.clear();
  };
  const writer: SseWriter = {
    get isClosed() {
      return closed;
    },
    writeRaw(chunk: string) {
      if (closed || res.destroyed) return;
      try {
        res.write(chunk);
      } catch {
        fireClose();
      }
    },
    close() {
      if (closed) return;
      fireClose();
      try {
        res.end();
      } catch {
        /* ignore */
      }
    },
    onClose(fn: () => void) {
      if (closed) fn();
      else closeListeners.add(fn);
    },
  };
  res.once('close', fireClose);
  setup(writer);
}

export function createWebSseResponse(setup: SseSetup, signal?: AbortSignal): Response {
  const encoder = new TextEncoder();
  let closed = false;
  const closeListeners = new Set<() => void>();
  let ctrl: ReadableStreamDefaultController<Uint8Array> | null = null;

  const fireClose = () => {
    if (closed) return;
    closed = true;
    for (const fn of closeListeners) {
      try {
        fn();
      } catch {
        /* ignore */
      }
    }
    closeListeners.clear();
  };

  const writer: SseWriter = {
    get isClosed() {
      return closed;
    },
    writeRaw(chunk: string) {
      if (closed || !ctrl) return;
      try {
        ctrl.enqueue(encoder.encode(chunk));
      } catch {
        fireClose();
      }
    },
    close() {
      if (closed) return;
      fireClose();
      try {
        ctrl?.close();
      } catch {
        /* ignore */
      }
    },
    onClose(fn: () => void) {
      if (closed) fn();
      else closeListeners.add(fn);
    },
  };

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      ctrl = controller;
      if (signal) {
        if (signal.aborted) {
          fireClose();
          try {
            controller.close();
          } catch {
            /* ignore */
          }
          return;
        }
        signal.addEventListener(
          'abort',
          () => {
            writer.close();
          },
          { once: true },
        );
      }
      setup(writer);
    },
    cancel() {
      fireClose();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, no-cache, no-transform',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY',
    },
  });
}

export function headersToRecord(headers: Headers): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  headers.forEach((v, k) => {
    out[k.toLowerCase()] = v;
  });
  return out;
}

export function errorToWebResponse(err: unknown): Response {
  const apiErr =
    err instanceof ApiError
      ? err
      : new ApiError('INTERNAL', err instanceof Error ? err.message : '服务内部错误。', 500);
  return new Response(JSON.stringify(apiErr.toBody()), {
    status: apiErr.status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY',
    },
  });
}

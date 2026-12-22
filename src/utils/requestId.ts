// Request ID (observability phase 2). One ID follows a request across services.
// An inbound X-Request-ID is kept when it is safe to log; otherwise the service makes one.
// The ID is untrusted input: it is length- and charset-limited so it cannot forge log lines.

import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';

export const REQUEST_ID_HEADER = 'x-request-id';

const store = new AsyncLocalStorage<string>();
const SAFE = /^[A-Za-z0-9._-]{8,64}$/;

/** A 16-hex-character ID. */
export function newRequestId(): string {
  return randomBytes(8).toString('hex');
}

/** Keep an inbound value only when it matches the safe pattern; otherwise return a new ID. */
export function acceptRequestId(inbound: unknown): string {
  return typeof inbound === 'string' && SAFE.test(inbound) ? inbound : newRequestId();
}

/** The current request's ID, or undefined outside a request. */
export function currentRequestId(): string | undefined {
  return store.getStore();
}

/** Run fn with an ID in scope (for jobs that start their own work, such as a Kuma alert). */
export function withRequestId<T>(id: string, fn: () => T): T {
  return store.run(id, fn);
}

/** Headers to add to an outgoing call so the next service keeps the same ID. */
export function requestIdHeaders(): Record<string, string> {
  const id = currentRequestId();
  return id ? { 'X-Request-ID': id } : {};
}

/**
 * Headers for an outgoing call from code with no request in scope (a Discord command, a timer).
 * It forwards the scoped ID when there is one and makes a new one otherwise, so the callee
 * still has an ID to log.
 */
export function outboundRequestIdHeaders(): Record<string, string> {
  return { 'X-Request-ID': currentRequestId() ?? newRequestId() };
}

/**
 * Headers for a call to Thalamus: the request ID goes out as X-Request-ID and as x-trace-id (PET-1081), so the
 * gateway's audit record carries the same ID that Reflex logged and trace_request finds both in one query.
 */
export function gatewayTraceHeaders(): Record<string, string> {
  const id = currentRequestId() ?? newRequestId();
  return { 'X-Request-ID': id, 'x-trace-id': id };
}

/** Express middleware: accept or make an ID, echo it on the response, and scope it. */
export function requestIdMiddleware(req: Request, res: Response, next: NextFunction): void {
  const id = acceptRequestId(req.header(REQUEST_ID_HEADER));
  res.setHeader('X-Request-ID', id);
  store.run(id, next);
}

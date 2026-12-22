// The trace ID that follows one question from the voice job to the answer (PET-1078, CHG-0002).
// Thalamus reads `x-trace-id` (its PET-1081) and writes it to the audit record, so one ID finds
// the voice job, the Thalamus call and the tracerr read in Loki. The request ID in scope is the trace.
import { currentRequestId } from './requestId.js';

// Thalamus drops an ID that fails this pattern, so send none rather than one it will not keep.
const TRACE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

/** `x-trace-id` for the request in scope, or no header when there is none or it would be dropped. */
export function traceHeaders(): Record<string, string> {
  const id = currentRequestId();
  return id && TRACE.test(id) ? { 'x-trace-id': id } : {};
}

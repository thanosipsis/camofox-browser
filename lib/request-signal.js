import { AsyncLocalStorage } from 'node:async_hooks';

// Async resources created by a route (including browser event handlers) may
// outlive it. Only propagate the signal, never the HTTP request or response.
const requests = new AsyncLocalStorage();

// A stack captured inside the close event would retain the response as its
// receiver for the lifetime of any detached async resource carrying the signal.
export const requestClosed = Object.freeze(Object.assign(new Error('Request closed'), { code: 'request_closed' }));

function cancel(controller) {
  controller.abort(requestClosed);
}

export function runWithRequestSignal(response, next) {
  const controller = new AbortController();
  if (response.destroyed || response.writableEnded) cancel(controller);
  else response.once('close', cancel.bind(null, controller));
  return requests.run(controller.signal, next);
}

export function requestSignal() {
  return requests.getStore();
}

import { setTimeout as delay } from 'node:timers/promises';

export function createCdpClient(socket, { timeoutMs = 5_000 } = {}) {
  let nextId = 0;
  let closed = false;
  const pending = new Map();
  const listeners = new Map();

  function rejectPending(error) {
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    pending.clear();
  }

  function onMessage(event) {
    let reply;
    try {
      reply = JSON.parse(event.data);
    } catch {
      return;
    }
    if (typeof reply?.method === 'string' && !Number.isInteger(reply?.id)) {
      const handlers = listeners.get(reply.method);
      if (handlers) {
        for (const handler of [...handlers]) {
          handler(reply.params);
        }
      }
      return;
    }
    if (!Number.isInteger(reply?.id)) return;

    const request = pending.get(reply.id);
    if (!request) return;
    pending.delete(reply.id);
    clearTimeout(request.timer);
    request.resolve(reply);
  }

  function onClose() {
    closed = true;
    socket.removeEventListener('message', onMessage);
    socket.removeEventListener('close', onClose);
    socket.removeEventListener('error', onError);
    listeners.clear();
    rejectPending(new Error('WebView debugger connection closed.'));
  }

  function onError() {
    closed = true;
    socket.removeEventListener('message', onMessage);
    socket.removeEventListener('close', onClose);
    socket.removeEventListener('error', onError);
    listeners.clear();
    rejectPending(new Error('WebView debugger connection failed.'));
  }

  async function sendRequest(method, params = {}, { timeoutErrorMessage } = {}) {
    if (closed) throw new Error('WebView debugger connection is closed.');
    const requestId = ++nextId;
    const response = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (pending.delete(requestId)) {
          reject(
            new Error(timeoutErrorMessage ?? `Timed out waiting for WebView ${method} response.`),
          );
        }
      }, timeoutMs);
      pending.set(requestId, { resolve, reject, timer });
    });

    try {
      socket.send(
        JSON.stringify({
          id: requestId,
          method,
          params,
        }),
      );
    } catch (error) {
      const request = pending.get(requestId);
      if (request) {
        pending.delete(requestId);
        clearTimeout(request.timer);
        request.reject(error);
      }
    }

    return response;
  }

  socket.addEventListener('message', onMessage);
  socket.addEventListener('close', onClose);
  socket.addEventListener('error', onError);

  return {
    async send(method, params = {}) {
      const reply = await sendRequest(method, params);
      if (reply.error) {
        throw new Error(`WebView ${method} failed (${reply.error.code}): ${reply.error.message}`);
      }
      return reply.result;
    },

    on(method, handler) {
      if (closed) return () => {};
      let handlers = listeners.get(method);
      if (!handlers) {
        handlers = new Set();
        listeners.set(method, handlers);
      }
      handlers.add(handler);
      return () => {
        handlers.delete(handler);
        if (handlers.size === 0) {
          listeners.delete(method);
        }
      };
    },

    async evaluate(expression) {
      const reply = await sendRequest(
        'Runtime.evaluate',
        { expression, returnByValue: true, awaitPromise: true },
        { timeoutErrorMessage: 'Timed out waiting for WebView evaluation response.' },
      );
      if (reply.error) {
        throw new Error(`WebView evaluation failed (${reply.error.code}): ${reply.error.message}`);
      }
      const exception = reply.result?.exceptionDetails;
      if (exception) {
        throw new Error(
          `WebView evaluation failed: ${exception.exception?.description ?? exception.text}`,
        );
      }
      return reply.result?.result?.value;
    },

    close() {
      if (closed) return;
      closed = true;
      socket.removeEventListener('message', onMessage);
      socket.removeEventListener('close', onClose);
      socket.removeEventListener('error', onError);
      listeners.clear();
      rejectPending(new Error('WebView debugger connection closed.'));
      socket.close();
    },
  };
}

// Attaching a CDP session to Android WebView holds a Chromium DevTools display
// wake lock (FLAG_KEEP_SCREEN_ON), masking the app's own window flags in
// `dumpsys window` until the debugger socket is closed.
export async function withoutCdpDebugger(
  { getClient, setClient, connect, settleDelayMs = 250 },
  operation,
) {
  const current = getClient();
  if (current) {
    await current.close();
    setClient(undefined);
    if (settleDelayMs > 0) await delay(settleDelayMs);
  }
  const result = await operation();
  setClient(await connect());
  return result;
}

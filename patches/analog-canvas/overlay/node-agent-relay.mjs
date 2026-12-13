import { WebSocketServer, WebSocket } from 'ws';
import { AgentSessionDO } from './worker/agent-session-do.ts';
import { EDITOR_PROTOCOL, routeAgentSessionRequest } from './worker/agent-session-runtime.ts';

export { WebSocket };

const routes = /^\/api\/agent\/(?:claims|connectors\/resume|sessions(?:\/[^/]+(?:\/(?:circuit|files|projects|control|status|activity|detached-editor))?)?)$/u;
const editorPath = /^\/api\/agent\/sessions\/([^/]+)\/editor$/u;

function rejectUpgrade(socket, status) {
  if (!socket.destroyed) socket.end(`HTTP/1.1 ${status} Upgrade rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

export function createNodeAgentRelay({ origin, onSessionEvent, onError = console.error }) {
  const url = new URL(origin);
  if (url.origin !== origin || url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port)
    throw new Error('A loopback http://127.0.0.1:<port> origin is required');
  const sessions = new Map();
  const sockets = new Set();
  const pending = new Set();
  const server = new WebSocketServer({ noServer: true, clientTracking: false,
    handleProtocols: protocols => protocols.has(EDITOR_PROTOCOL) && EDITOR_PROTOCOL });
  let closing;
  let alarmsFired = 0;

  function track(promise) {
    pending.add(promise);
    const done = () => pending.delete(promise);
    promise.then(done, done);
    return promise;
  }

  function allocate(id) {
    const data = new Map();
    const editors = new Set();
    const record = { editors, timer: undefined };
    function clearAlarm() {
      clearTimeout(record.timer);
      record.timer = undefined;
    }
    function dispose() {
      clearAlarm();
      data.clear();
      if (sessions.get(id) === record) sessions.delete(id);
      for (const socket of editors) socket.close(4003, 'Session ended');
    }
    const storage = {
      async get(key) { return structuredClone(data.get(key)); },
      async put(key, value) { data.set(key, structuredClone(value)); },
      async list({ limit }) { return structuredClone(new Map([...data].slice(0, limit))); },
      async delete(keys) { return keys.filter(key => data.delete(key)).length; },
      async deleteAll() { dispose(); },
      async setAlarm(time) {
        if (!Number.isFinite(time)) throw new TypeError('Invalid alarm time');
        clearAlarm();
        if (closing || sessions.get(id) !== record) return;
        record.timer = setTimeout(() => {
          record.timer = undefined;
          alarmsFired++;
          track(record.session.alarm()).catch(onError);
        }, Math.max(0, Math.min(time - Date.now(), 2_147_483_647)));
      },
    };
    record.dispose = dispose;
    record.setAlarm = storage.setAlarm;
    sessions.set(id, record);
    record.session = new AgentSessionDO({
      storage,
      acceptWebSocket: socket => editors.add(socket),
      getWebSockets: () => [...editors],
    }, { AGENT_ALLOWED_ORIGIN: origin, onSessionEvent });
    return record;
  }

  const namespace = {
    getByName(id) {
      return { async fetch(input, init) {
        const request = new Request(input, init);
        if (closing) return new Response(null, { status: 503 });
        const creating = new URL(request.url).pathname === '/create' && !sessions.has(id);
        const record = creating ? allocate(id) : sessions.get(id);
        if (!record) return Response.json({ ok: false, error: {
          code: 'SESSION_NOT_FOUND', message: 'Session not found',
        } }, { status: 404 });
        let response;
        try {
          response = await record.session.fetch(request);
          return response;
        } finally {
          if (creating && !response?.ok) record.dispose();
        }
      } };
    },
  };

  async function fetch(input, init) {
    const request = new Request(input, init);
    const target = new URL(request.url);
    if (closing) return new Response(null, { status: 503 });
    if (target.origin !== origin || !routes.test(target.pathname)) return new Response(null, { status: 404 });
    return track(routeAgentSessionRequest(request, { AGENT_SESSION: namespace, AGENT_ALLOWED_ORIGIN: origin }));
  }

  async function upgrade(request, socket, head) {
    const target = new URL(request.url, origin);
    const match = editorPath.exec(target.pathname);
    if (closing || target.origin !== origin || request.headers.host !== url.host ||
        (request.headers.origin && request.headers.origin !== origin)) return rejectUpgrade(socket, 403);
    const record = match && sessions.get(match[1]);
    if (!record) return rejectUpgrade(socket, 404);
    const protocols = request.headers['sec-websocket-protocol']?.split(',').map(value => value.trim());
    if (protocols?.length !== 2 || protocols[0] !== EDITOR_PROTOCOL || !protocols[1]) return rejectUpgrade(socket, 401);
    const denied = await record.session.authorizeEditorUpgrade(new Request(target, { headers: request.headers }));
    if (denied || closing || sessions.get(match[1]) !== record) return rejectUpgrade(socket, denied?.status ?? 403);
    server.handleUpgrade(request, socket, head, editor => {
      sockets.add(editor);
      const fail = error => {
        editor.terminate();
        onError(error);
      };
      editor.on('error', fail);
      editor.once('close', (code, reason) => {
        sockets.delete(editor);
        record.editors.delete(editor);
        track(record.session.webSocketClose(editor, code, reason.toString())).catch(onError);
      });
      editor.on('message', (data, binary) => {
        const message = binary ? data.buffer.slice(data.byteOffset, data.byteOffset + data.length) : data.toString('utf8');
        track(record.session.webSocketMessage(editor, message)).catch(fail);
      });
      track(record.session.attachEditorSocket(editor)).catch(fail);
    });
  }

  async function shutdown() {
    const closed = new Promise(resolve => server.close(resolve));
    for (const editor of sockets) {
      track(new Promise(resolve => editor.once('close', resolve)));
      editor.terminate();
    }
    for (const record of sessions.values()) record.dispose();
    await closed;
    while (pending.size) await Promise.allSettled([...pending]);
  }

  return {
    fetch,
    handleUpgrade(request, socket, head) {
      return track(upgrade(request, socket, head)).catch(error => {
        socket.destroy();
        onError(error);
      });
    },
    scheduleAlarm(id, time) {
      const record = sessions.get(id);
      if (!record) throw new Error('Session not found');
      return record.setAlarm(time);
    },
    stats() {
      const records = [...sessions.values()];
      return { sessions: sessions.size, sockets: sockets.size, alarmsFired,
        timers: records.reduce((total, record) => total + Number(!!record.timer) + record.session.pendingCount, 0),
        pending: pending.size };
    },
    close() { return closing ??= shutdown(); },
  };
}

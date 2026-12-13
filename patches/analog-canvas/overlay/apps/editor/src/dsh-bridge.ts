import type { UseAgentSessionResult } from './agent/use-agent-session';

type Binding = { workspaceId: string; projectId: string };
type Editor = {
  currentId(): string;
  projectId(): string;
  activeId: string;
  ready: boolean;
  flushNativeWorkspace(): Promise<void>;
  session: UseAgentSessionResult | null;
};
type Transport = { revoke(): Promise<void>; stop(): void };
type Owner = { instanceToken: string; ownerGeneration: number | string };
type Mount = (id: string, owned: () => boolean) => Promise<void | (() => void)>;
type Handoff = { id: string; state: 'flushing' | 'ready' | 'committing'; deadline: number };

const editorInstanceId = new URLSearchParams(location.search).get('instance');
let owner: Owner | undefined;
let control: WebSocket;
let editor: Editor | undefined;
let transport: Transport | undefined;
let approved: Binding | undefined;
let pairing: (Binding & { previous: string | null; started: boolean }) | undefined;
let pending: string | undefined;
let handoff: Handoff | undefined;
let root: HTMLElement;
let unmount: (() => void) | undefined;
let released = false;

export function storageKey(key: string) {
  if (!owner || !editorInstanceId) throw new Error('No editor ownership');
  return `${key}:${editorInstanceId}`;
}

export function persistenceEnabled() { return !!owner && !released; }

export function instanceFetch(path: string, init: RequestInit = {}) {
  const url = new URL(path, location.origin);
  if (!owner || released || url.origin !== location.origin ||
      !/^\/(?:desktop\/project\/[^/]+|api\/agent\/sessions(?:\/[^/]+(?:\/(?:control|status))?)?)$/u.test(url.pathname))
    throw new Error('Editor request outside owned instance');
  const headers = new Headers(init.headers);
  headers.set('X-Canvas-Instance-Id', editorInstanceId!);
  headers.set('X-Canvas-Instance-Token', owner.instanceToken);
  return fetch(url, { ...init, headers, redirect: 'error', signal: init.signal ?? AbortSignal.timeout(30_000) });
}

function send(type: string, fields: Record<string, unknown> = {}) {
  if (!owner || control.readyState !== WebSocket.OPEN) throw new Error('Control connection closed');
  control.send(JSON.stringify({ type, ownerGeneration: owner.ownerGeneration, ...fields }));
}

function active(binding: Binding | undefined) {
  return !!owner && !released && !handoff && !!binding && !!editor?.ready &&
    editor.currentId() === editor.activeId && editor.currentId() === binding.workspaceId &&
    editor.projectId() === binding.projectId;
}

export function mayDispatch(workspaceId: string | undefined, projectId: string) {
  return active(approved) && approved?.projectId === projectId && (!workspaceId || workspaceId === approved.workspaceId);
}

export function pairingAllowed(projectId: string) {
  if (!pairing || pairing.started || pairing.projectId !== projectId || !active(pairing)) return false;
  pairing.started = true;
  return true;
}

function tryAutoPair() {
  if (!owner || !pending || pairing || released || handoff) return;
  if (!editor?.ready || !transport || !editor.session || editor.session.pendingOperation) return;
  if (editor.currentId() !== editor.activeId) return;
  const session = editor.session;
  const requestId = pending;
  approved = undefined;
  pairing = { workspaceId: editor.currentId(), projectId: editor.projectId(), previous: session.claimCode, started: false };
  void session.newConnection().catch(() => {
    pairing = undefined;
    if (owner && pending === requestId) {
      pending = undefined;
      send('pairing-failed', { requestId });
    }
  });
}

export function bindTransport(next: Transport) {
  transport = next;
  tryAutoPair();
  return () => { if (transport === next) transport = undefined; };
}

export function bindEditor(next: Editor) {
  editor = next;
  const session = next.session;
  if (pairing && session) {
    if (!active(pairing) || session.error) {
      const requestId = pending;
      pairing = undefined;
      pending = undefined;
      if (requestId) send('pairing-failed', { requestId });
    } else if (pairing.started && session.claimCode && session.claimCode !== pairing.previous) {
      const { projectId, workspaceId } = pairing;
      const requestId = pending;
      approved = { workspaceId, projectId };
      pairing = undefined;
      pending = undefined;
      send('pairing-claim', { requestId, claimCode: session.claimCode, workspaceId, projectId });
    }
  }
  tryAutoPair();
  return () => { if (editor === next) editor = undefined; };
}

function action(label: string, run: () => void) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = label;
  button.style.cssText = 'margin-top:4px;padding:10px 24px;font-size:15px;font-weight:600;border-radius:10px;border:1px solid #2563eb;background:#2563eb;color:#ffffff;cursor:pointer';
  button.onclick = event => { if (event.isTrusted) run(); };
  return button;
}

function renderNoticeCard(title: string, subtitle?: string, button?: HTMLButtonElement) {
  const wrap = document.createElement('div');
  wrap.className = 'ns-bridge-notice';
  wrap.style.cssText = 'min-height:100vh;width:100%;display:flex;align-items:center;justify-content:center;padding:24px;box-sizing:border-box;background:Canvas;color:CanvasText';
  const card = document.createElement('section');
  card.setAttribute('role', 'status');
  card.style.cssText = 'max-width:440px;width:100%;padding:28px 24px;border-radius:14px;border:1px solid color-mix(in srgb,CanvasText 18%,transparent);background:Canvas;color:CanvasText;box-shadow:0 10px 30px rgba(0,0,0,.12);text-align:center;display:flex;flex-direction:column;align-items:center;gap:12px;box-sizing:border-box';
  const heading = document.createElement('h2');
  heading.textContent = title;
  heading.style.cssText = 'margin:0;font-size:20px;font-weight:600;line-height:1.35';
  const nodes: HTMLElement[] = [heading];
  if (subtitle) {
    const desc = document.createElement('p');
    desc.textContent = subtitle;
    desc.style.cssText = 'margin:0;font-size:14px;line-height:1.6;opacity:.78';
    nodes.push(desc);
  }
  if (button) nodes.push(button);
  card.replaceChildren(...nodes);
  wrap.replaceChildren(card);
  root.replaceChildren(wrap);
}

function rollback(id: string) {
  if (!handoff || handoff.id !== id || handoff.state === 'committing') return;
  clearTimeout(handoff.deadline);
  handoff = undefined;
  root.inert = false;
  tryAutoPair();
  send('handoff-rolled-back', { requestId: id });
}

async function prepareHandoff(id: string) {
  if (!editor?.ready || handoff || released || pairing || editor.session?.status === 'working' || editor.session?.pendingOperation) {
    send('handoff-busy', { requestId: id });
    return;
  }
  const step: Handoff = { id, state: 'flushing', deadline: window.setTimeout(() => rollback(id), 30_000) };
  handoff = step;
  root.inert = true;
  try {
    await editor.flushNativeWorkspace();
    if (handoff !== step) return;
    step.state = 'ready';
    send('handoff-ready', { requestId: id });
  } catch (error) {
    rollback(id);
    console.error('Canvas workspace flush failed', error);
  }
}

async function commitHandoff(id: string, surface: 'sidebar' | 'standalone') {
  const step = handoff;
  if (!step || step.id !== id || step.state !== 'ready') return;
  step.state = 'committing';
  clearTimeout(step.deadline);
  const connection = transport;
  try {
    await connection?.revoke();
  } catch (error) {
    step.state = 'ready';
    rollback(id);
    console.error('Canvas revoke failed', error);
    return;
  }
  if (step !== handoff || !owner) return;
  approved = undefined;
  released = true;
  connection?.stop();
  unmount?.();
  unmount = undefined;
  root.inert = false;
  if (surface === 'sidebar') {
    renderNoticeCard('已切回侧栏', '电路画布已回到工作台右侧边栏，你可以直接关闭此标签页。');
  } else {
    renderNoticeCard('已在独立标签页打开', '当前电路图正在独立全屏标签页中编辑，点击下方按钮可随时切回侧栏。', action('切回侧栏', () => {
      window.parent.postMessage('novosense-analog-canvas:return-to-sidebar', '*');
    }));
  }
  send('handoff-complete', { requestId: id });
}

function applyTheme(theme: unknown) {
  if (theme !== 'dark' && theme !== 'light') return;
  document.documentElement.classList.toggle('light', theme === 'light');
  document.documentElement.style.colorScheme = theme;
}

export function connectControl(container: HTMLElement, mount: Mount) {
  root = container;
  if (!editorInstanceId || !/^[\w-]{1,128}$/u.test(editorInstanceId) ||
      location.hostname !== '127.0.0.1' || location.protocol !== 'http:' || !location.port) {
    renderNoticeCard('请从工作台打开编辑器', '此页面需由 NovaLab 工作台启动。');
    return;
  }
  const id = editorInstanceId;
  renderNoticeCard('正在连接工作台…');
  control = new WebSocket(`ws://127.0.0.1:${location.port}/novosense/control?instance=${encodeURIComponent(id)}`);
  const timeout = window.setTimeout(() => control.close(), 10_000);
  const occupied = '此编辑器已在其他窗口打开，请返回原窗口';
  let notice = '工作台连接已断开，请刷新重试';
  control.onclose = event => {
    clearTimeout(timeout);
    clearTimeout(handoff?.deadline);
    handoff = undefined;
    owner = undefined;
    pairing = undefined;
    pending = undefined;
    approved = undefined;
    if (released && event.code === 1000) return;
    if (released) { renderNoticeCard(notice); return; }
    root.inert = true;
    transport?.stop();
    unmount?.();
    renderNoticeCard(event.code === 4409 || event.reason.includes('ALREADY_OPEN_ELSEWHERE') ? occupied : notice);
  };
  control.onmessage = async event => {
    try {
      const message = JSON.parse(event.data);
      if (message.status === 409 || message.code === 'ALREADY_OPEN_ELSEWHERE') {
        notice = occupied;
        control.close();
        return;
      }
      if (!owner) {
        if (message.type !== 'owner-granted' || !['number', 'string'].includes(typeof message.ownerGeneration) ||
            typeof message.instanceToken !== 'string' || !message.instanceToken) return;
        clearTimeout(timeout);
        const grant = { ownerGeneration: message.ownerGeneration, instanceToken: message.instanceToken };
        owner = grant;
        applyTheme(message.theme);
        unmount = (await mount(id, () => owner === grant)) || undefined;
        return;
      }
      if (message.ownerGeneration !== undefined && message.ownerGeneration !== owner.ownerGeneration) return;
      if (message.type === 'theme') applyTheme(message.theme);
      const requestId = message.requestId;
      if (typeof requestId !== 'string' || !requestId || released) return;
      switch (message.type) {
        case 'pairing-pending':
          if (!pairing) { pending = requestId; tryAutoPair(); }
          break;
        case 'pairing-cancelled':
          if (pending === requestId) { pending = undefined; pairing = undefined; }
          break;
        case 'handoff-prepare': await prepareHandoff(requestId); break;
        case 'handoff-cancel':
        case 'handoff-open-failed': rollback(requestId); break;
        case 'handoff-commit':
          if (message.surface === 'sidebar' || message.surface === 'standalone') await commitHandoff(requestId, message.surface);
          break;
      }
    } catch (error) {
      console.error('Canvas control failed', error);
      control.close();
    }
  };
  const freezeInput = (event: Event) => {
    if (!handoff || released) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  for (const type of ['keydown', 'keyup', 'beforeinput', 'pointerdown', 'pointerup', 'click', 'cut', 'paste', 'drop'])
    window.addEventListener(type, freezeInput, true);
  document.addEventListener('click', event => {
    const anchor = event.target instanceof Element && event.target.closest('a[href]');
    if (anchor && new URL(anchor.getAttribute('href')!, location.href).origin !== location.origin) event.preventDefault();
  }, true);
  window.addEventListener('pagehide', () => control.close(), { once: true });
}

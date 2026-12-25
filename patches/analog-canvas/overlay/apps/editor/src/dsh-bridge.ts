import type { UseAgentSessionResult } from './agent/use-agent-session';
import type { createWorkspace, WorkspacePorts } from './novosense-workspace';

type Binding = { workspaceId: string; projectId: string };
type Editor = {
  currentId(): string;
  projectId(): string;
  activeId: string;
  ready: boolean;
  launching: boolean;
  workspace: WorkspacePorts;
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
let closing: 'flushing' | 'prepared' | 'committing' | undefined;
type BridgeEnv = { locale: 'zh' | 'en'; defaultLibraryPath: string; entrySurface: 'main' | 'sidebar' };
let environment: BridgeEnv = { locale: 'zh', defaultLibraryPath: '', entrySurface: 'sidebar' };
const subscriptions = new Set<() => void>();
export const getBridgeEnv = () => environment;
export function subscribeBridgeEnv(listener: () => void) {
  subscriptions.add(listener);
  return () => { subscriptions.delete(listener); };
}

function updateEnvironment(message: Record<string, unknown>) {
  applyTheme(message.theme);
  environment = {
    locale: message.locale === 'en' || message.locale === 'zh' ? message.locale : environment.locale,
    defaultLibraryPath: typeof message.defaultLibraryPath === 'string' ? message.defaultLibraryPath : environment.defaultLibraryPath,
    entrySurface: message.entrySurface === 'main' || message.entrySurface === 'sidebar' ? message.entrySurface : environment.entrySurface,
  };
  document.documentElement.lang = environment.locale;
  for (const notify of subscriptions) notify();
}

function parentOrigin() {
  if (window.parent === window) return null;
  const origin = document.referrer ? new URL(document.referrer).origin : location.origin;
  return /^http:\/\/127\.0\.0\.1(?::\d+)?$/u.test(origin) ? origin : null;
}

function postToParent(message: unknown) {
  const origin = parentOrigin();
  if (!origin) return false;
  window.parent.postMessage(message, origin);
  return true;
}

const envelope = { channel: 'novosense-analog-canvas', version: 1, editorInstanceId };
export function requestWorkbenchAction(type: 'open-project' | 'new-canvas') {
  return postToParent({ ...envelope, type });
}

export function isWorkbenchEmbedded() {
  return !!parentOrigin() && !!editorInstanceId;
}

export type WorkbenchExportResult = { status: 'saved' | 'cancelled'; path?: string | undefined };
export type WorkbenchImportResult = { status: 'selected'; files: File[] } | { status: 'cancelled' };

function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function requestWorkbenchImport(options: {
  accept: string[];
  multiple: boolean;
  label: string;
}): Promise<WorkbenchImportResult | null> {
  const origin = parentOrigin();
  if (!origin || !editorInstanceId) return Promise.resolve(null);
  const requestId = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    const onMessage = (event: MessageEvent) => {
      if (event.source !== window.parent || event.origin !== origin) return;
      const data = event.data as Record<string, unknown> | null;
      if (!data || typeof data !== 'object') return;
      if (data.channel !== 'novosense-analog-canvas' || data.version !== 1) return;
      if (data.editorInstanceId !== editorInstanceId || data.type !== 'import-file-result' || data.requestId !== requestId) return;
      window.removeEventListener('message', onMessage);
      if (data.status === 'cancelled') {
        resolve({ status: 'cancelled' });
        return;
      }
      if (data.status === 'selected' && Array.isArray(data.files)) {
        const files: File[] = [];
        for (const item of data.files) {
          if (item && typeof item === 'object' && typeof (item as Record<string, unknown>).name === 'string' && typeof (item as Record<string, unknown>).bytesBase64 === 'string') {
            const rec = item as { name: string; bytesBase64: string; mediaType?: string };
            files.push(new File([base64ToBytes(rec.bytesBase64)], rec.name, { type: rec.mediaType || 'text/plain' }));
          }
        }
        resolve({ status: 'selected', files });
        return;
      }
      reject(new Error(typeof data.error === 'string' && data.error ? data.error : 'Import failed'));
    };
    window.addEventListener('message', onMessage);
    window.parent.postMessage({
      ...envelope,
      type: 'import-file',
      requestId,
      accept: options.accept,
      multiple: options.multiple,
      label: options.label,
    }, origin);
  });
}

export function requestWorkbenchExport(file: {
  suggestedName: string;
  mediaType: string;
  bytesBase64: string;
}): Promise<WorkbenchExportResult | null> {
  const origin = parentOrigin();
  if (!origin || !editorInstanceId) return Promise.resolve(null);
  const requestId = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    const onMessage = (event: MessageEvent) => {
      if (event.source !== window.parent || event.origin !== origin) return;
      const data = event.data as Record<string, unknown> | null;
      if (!data || typeof data !== 'object') return;
      if (data.channel !== 'novosense-analog-canvas' || data.version !== 1) return;
      if (data.editorInstanceId !== editorInstanceId || data.type !== 'export-file-result' || data.requestId !== requestId) return;
      window.removeEventListener('message', onMessage);
      if (data.status === 'saved') resolve({ status: 'saved', path: typeof data.path === 'string' ? data.path : undefined });
      else if (data.status === 'cancelled') resolve({ status: 'cancelled' });
      else reject(new Error(typeof data.error === 'string' && data.error ? data.error : 'Export failed'));
    };
    window.addEventListener('message', onMessage);
    window.parent.postMessage({
      ...envelope,
      type: 'export-file',
      requestId,
      suggestedName: file.suggestedName,
      mediaType: file.mediaType,
      bytesBase64: file.bytesBase64,
    }, origin);
  });
}

type WorkspaceController = ReturnType<typeof createWorkspace>;
const fallbackWorkspace: WorkspaceController = {
  bind() {},
  disconnect() {},
  inspect() {
    return { projectTitle: '', filePath: null, dirty: false, unsafe: false, busy: false, pendingEdits: false, bound: false, sequence: 0 };
  },
  async save() { return { status: 'failed', message: 'Editor not ready', dirty: true }; },
  setDetailsPending() {},
  restoring() { return false; },
  async restoreVersion() { throw new Error('Editor not ready'); },
};
let workspace: WorkspaceController = fallbackWorkspace;
export function registerWorkspaceFactory(factory: typeof createWorkspace) {
  workspace = factory(state => {
    if (!owner || released || control.readyState !== WebSocket.OPEN) return;
    send('editor-state', { state });
    postToParent({ ...envelope, type: 'state', state, ownerGeneration: owner.ownerGeneration });
  });
}
export function setDetailsPending(pending: boolean) {
  workspace.setDetailsPending(pending);
}
export function restoreVersion(id: string, version: string, expectedText: string) {
  if (inputFrozen()) throw new Error('Editor is busy');
  return workspace.restoreVersion(id, version, expectedText);
}

function inputFrozen() {
  return !!handoff || !!closing || !!editor?.launching || workspace.restoring();
}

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
  return !!owner && !released && !inputFrozen() && !!binding && !!editor?.ready &&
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
  if (!owner || !pending || pairing || released || inputFrozen()) return;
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
  root.inert = !!handoff || !!closing || next.launching;
  workspace.bind(next.workspace);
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
  if (!editor?.ready || inputFrozen() || released || pairing || workspace.inspect().busy || editor.session?.status === 'working' || editor.session?.pendingOperation) {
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
  const isMain = environment.entrySurface === 'main';
  if (surface === 'sidebar') {
    renderNoticeCard(
      isMain ? '已切回主页面' : '已切回侧栏',
      isMain ? '电路画布已回到工作台主页面，你可以直接关闭此标签页' : '电路画布已回到工作台右侧边栏，你可以直接关闭此标签页',
    );
  } else {
    renderNoticeCard(
      '已在独立标签页打开',
      isMain ? '当前电路图正在独立全屏标签页中编辑，点击下方按钮可随时切回主页面' : '当前电路图正在独立全屏标签页中编辑，点击下方按钮可随时切回侧栏',
      action(isMain ? '切回主页面' : '切回侧栏', () => {
      postToParent('novosense-analog-canvas:return-to-sidebar');
    }));
  }
  send('handoff-complete', { requestId: id });
}

function applyTheme(theme: unknown) {
  if (theme !== 'dark' && theme !== 'light') return;
  document.documentElement.classList.toggle('light', theme === 'light');
  document.documentElement.style.colorScheme = theme;
}

function cancelClose() {
  closing = undefined;
  root.inert = !!handoff || !!editor?.launching;
  tryAutoPair();
}

async function editorCommand(type: string, requestId: string, projectName: unknown, reason?: unknown) {
  const grant = owner;
  const reply = (fields: Record<string, unknown>) => {
    if (owner === grant && control.readyState === WebSocket.OPEN)
      send('editor-command-result', { requestId, ...fields });
  };
  try {
    if (!editor && type !== 'editor-commit-close') throw new Error('Editor not ready');
    let result;
    switch (type) {
      case 'editor-inspect':
        result = workspace.inspect();
        break;
      case 'editor-save':
        if (projectName !== undefined && typeof projectName !== 'string') throw new Error('Invalid project name');
        result = inputFrozen() ? { status: 'busy', dirty: true } : await workspace.save(projectName);
        break;
      case 'editor-prepare-close':
        if (!editor || inputFrozen() || workspace.inspect().busy || editor.session?.status === 'working' || editor.session?.pendingOperation)
          throw new Error('Editor busy');
        closing = 'flushing';
        root.inert = true;
        try {
          await editor.flushNativeWorkspace();
        } catch (error) {
          cancelClose();
          throw error;
        }
        if (closing !== 'flushing' || !owner) throw new Error('Close cancelled');
        closing = 'prepared';
        result = workspace.inspect();
        break;
      case 'editor-cancel-close':
        if (closing === 'committing') throw new Error('Already closing');
        cancelClose();
        result = workspace.inspect();
        break;
      case 'editor-commit-close': {
        if (closing === 'committing' || handoff || workspace.restoring()) throw new Error('Editor busy');
        closing = 'committing';
        root.inert = true;
        const connection = transport;
        try {
          await connection?.revoke();
        } catch (error) {
          cancelClose();
          throw error;
        }
        if (owner !== grant) return;
        released = true;
        approved = undefined;
        connection?.stop();
        unmount?.();
        unmount = undefined;
        closing = undefined;
        root.inert = false;
        if (reason === 'move') {
          renderNoticeCard(
            environment.locale === 'en' ? 'Moved to another window' : '画布已移至其他窗口',
            environment.locale === 'en'
              ? 'This project is now open in another session or window. You can close this tab.'
              : '此工程已在其他会话或窗口中打开，你可以关闭此标签页。',
          );
        }
        reply({ ok: true, result: { closed: true } });
        control.close(1000, 'EDITOR_CLOSED');
        return;
      }
      default: throw new Error('Unknown editor command');
    }
    reply({ ok: true, result });
  } catch (error) {
    reply({ ok: false, error: { code: 'EDITOR_COMMAND_FAILED', message: error instanceof Error ? error.message : String(error) } });
  }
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
  const events = new AbortController();
  control.onclose = event => {
    events.abort();
    workspace.disconnect();
    closing = undefined;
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
        updateEnvironment(message);
        unmount = (await mount(id, () => owner === grant && !released)) || undefined;
        return;
      }
      if (message.ownerGeneration !== undefined && message.ownerGeneration !== owner.ownerGeneration) return;
      if (message.type === 'theme') updateEnvironment(message);
      const requestId = message.requestId;
      if (typeof requestId !== 'string' || !requestId.trim() || released) return;
      if (typeof message.type === 'string' && message.type.startsWith('editor-')) {
        if (message.ownerGeneration === owner.ownerGeneration)
          await editorCommand(message.type, requestId, message.projectName, message.reason);
        return;
      }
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
    if (!inputFrozen() || released) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  for (const type of ['keydown', 'keyup', 'beforeinput', 'pointerdown', 'pointerup', 'click', 'cut', 'paste', 'drop'])
    window.addEventListener(type, freezeInput, { capture: true, signal: events.signal });
  document.addEventListener('click', event => {
    const anchor = event.target instanceof Element && event.target.closest('a[href]');
    if (anchor && new URL(anchor.getAttribute('href')!, location.href).origin !== location.origin) event.preventDefault();
  }, { capture: true, signal: events.signal });
  window.addEventListener('pagehide', () => control.close(), { once: true, signal: events.signal });
}

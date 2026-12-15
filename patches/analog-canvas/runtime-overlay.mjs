export function applyRuntimeOverlay(patch) {
  patch('worker/agent-session-runtime.ts', replace => {
    replace('  BROWSER_LAUNCH_PATH,\n', '');
    replace('import { editorLaunchPage } from "./agent-editor-launch";\n', '');
    replace(/  if \(url.pathname === BROWSER_LAUNCH_PATH && request.method === "POST"\) \{[\s\S]*?\n  \}\n/gu, '');
  });
  patch('worker/agent-session-do.ts', replace => {
    replace('import { AgentArtifacts } from "./agent-artifacts";\n', '');
    replace('  type AgentFileResourceResponse,\n', '');
    replace(/\/\*\* Downloads an ended session[^\n]+\nconst ARTIFACT_CLEANUP_KEY[^\n]+\nconst ARTIFACT_CLEANUP_RETRY_MS[^\n]+\n/gu, '');
    replace('  private readonly artifacts: AgentArtifacts;\n', '');
    replace(/    this.artifacts = new AgentArtifacts\([\s\S]*?\n    \);\n/gu, '');
    replace(/    if \(\n      url.pathname.startsWith\("\/artifacts\/"\)[\s\S]*?(?=    if \(request.method === "POST" && url.pathname === "\/claim")/gu, '');
    replace(/    await this.artifacts.maintenance\(\);[\s\S]*?(?=    const tombstone = )/gu,
      `    const scheduleNext = (time: number) => this.state.storage.setAlarm?.(time);\n`);
    replace(/  async alarm\(\): Promise<void> \{[\s\S]*?(?=  private async create\()/gu, block => block
      .replace(/^ +if \(Number.isFinite\(retryAt\)\).*\n/gmu, '')
      .replace(/await scheduleNext\(\s*Math\.min\(\s*(machine\.expiresAt[^,]*),\s*\(await this\.artifacts\.nextMaintenanceAt\(\)\) \?\? Infinity,\s*\),\s*\);/gu, 'await scheduleNext($1);'));
    replace(/        Math.min\(\n          Math.max\(Date.now\(\), this.machine.expiresAt - EXPIRY_WARNING_MS\),[\s\S]*?\n        \),/gu,
      '        Math.max(Date.now(), this.machine.expiresAt - EXPIRY_WARNING_MS),');
    replace(/      const result =\n        fileRequest.operation === "simulation-input"[\s\S]*? : await this.forwardToEditor\(/gu,
      '      const result = await this.forwardToEditor(');
    replace(/  private async releaseArtifactLease\([\s\S]*?(?=  private async simulation\()/gu, '');
    replace(/    const left = \[\n      \.\.\.\(\(await this.state.storage.get<string\[\]>\(ARTIFACT_CLEANUP_KEY\)[\s\S]*?\n    \];\n/gu, '');
    replace(/    if \(!left.length\) return;\n    await this.state.storage.put\(ARTIFACT_CLEANUP_KEY,[\s\S]*?ARTIFACT_CLEANUP_RETRY_MS\);\n/gu, '');
    replace('  type WebSocketPairConstructor,\n', '');
    replace('  EDITOR_PROTOCOL,\n', '');
    replace('  AGENT_SSE_KEEPALIVE_INTERVAL_MS,\n', '');
    replace(/  private readonly eventSubscribers = [\s\S]*?(?=  constructor\()/gu, '');
    replace(/    if \(request.method === "GET" && url.pathname === "\/events"\) \{[^}]*\}\n/gu, '');
    replace(/  private async events\([\s\S]*?(?=  private async control\()/gu, '');
    replace(/    for \(const subscriber of \[\.\.\.this\.eventSubscribers.keys\(\)\]\) \{\n      this.removeEventSubscriber\(subscriber, true\);\n    \}\n/gu, '');
    replace(/    for \(const subscriber of \[\.\.\.this\.eventSubscribers.keys\(\)\]\)\n      this.removeEventSubscriber\(subscriber, true\);\n/gu, '');
    replace(/  private emit\(event:[\s\S]*?(?=  private notifyEditor)/gu,
      `  private emit(event: AgentSessionEvent): void {
    this.env.onSessionEvent?.(event);
  }

  get pendingCount() { return this.pendingForwards.size; }

`);
    replace('private readonly env: AgentSessionEnv,',
      'private readonly env: AgentSessionEnv & { onSessionEvent?: (event: AgentSessionEvent) => void },');
    replace('return await this.connectEditor(request, machine);', 'return jsonResponse({ error: "Upgrade required" }, 426);');
    replace(/  private async connectEditor\([\s\S]*?(?=    if \(request.headers.get\("upgrade"\))/gu,
      `  async authorizeEditorUpgrade(request: Request): Promise<Response | null> {
    await this.ready;
    const machine = await this.loadMachine();
    if (!machine) return jsonResponse({ error: "Session not found" }, 404);
`);
    replace(/    const version = await this.state.storage.get<string \| null>\(\n      ADAPTER_VERSION_KEY,\n    \);\n/gu, '');
    replace(/    const Pair = \([\s\S]*?    this.state.acceptWebSocket\(pair\[1\], \[EDITOR_SOCKET_TAG\]\);/gu,
      `    return null;
  }

  async attachEditorSocket(editor: WebSocket) {
    const machine = this.machine;
    const status = machine?.statusAt(Date.now());
    if (!machine || status === "revoked" || status === "expired") {
      editor.close(4003, "Session ended");
      return;
    }
    const previousSockets = this.state.getWebSockets?.(EDITOR_SOCKET_TAG) ?? [];
    this.state.acceptWebSocket!(editor, [EDITOR_SOCKET_TAG]);
    const version = await this.state.storage.get<string | null>(ADAPTER_VERSION_KEY);`);
    replace(/    if \(status === "paused"\) \{\n      pair\[1\]\.send[\s\S]*?    \} as ResponseInit & \{ webSocket: WebSocket \}\);/gu,
      block => block.split('    return new Response')[0].replaceAll('pair[1].send', 'editor.send').trimEnd());
  });

  patch('apps/desktop/src/project-library.ts', replace => {
    replace('import { createHash, randomUUID }', `import { allocateProject, discardAllocation, checkManagementDirectories } from "./novosense-allocation.js";
import { randomUUID }`);
    replace('          directories = await readdir(scanRoot,', `          await checkManagementDirectories(scanRoot);
          directories = await readdir(scanRoot,`);
    replace('          const entry: LibraryProject = {', `          let pendingCreation = false;
          const entry: LibraryProject = {`);
    replace('              let wasMissing = false;', `              pendingCreation = true;
              let wasMissing = false;`);
    replace('if (!/^[a-f0-9-]{36}$/u.test(directory.name)) continue;',
      'if (!pendingCreation && !/^[a-f0-9-]{36}$/u.test(directory.name)) continue;');
    replace(/    async allocate\(creation\?: [\s\S]*?(?=    async selectRoot\()/gu,
      `    async allocate(creation?: { key?: string; bytes?: Buffer; name?: string }) {
      const value = await load();
      return allocateProject(activeRoot(value).path, value.roots, creation);
    },
    async discardFailedAllocation(path: string) {
      return discardAllocation((await load()).roots, path);
    },
`);
  });

  patch('apps/desktop/src/project-files.ts', replace => {
    replace('class FileConflict extends Error {}', 'export class FileConflict extends Error {}');
    replace('async function commitProjectFile(', 'export async function commitProjectFile(');
  });

  patch('packages/agent-client/src/session-transport.ts', replace => {
    replace('  AgentCapabilitiesResponseSchema,', `  AgentCapabilitiesResponseSchema,
  isReadOnlyCircuitRequest, isReadOnlyFileRequest, isReadOnlyProjectRequest, isReadOnlySimulationRequest,
  type AgentFileResourceRequest, type AgentProjectResourceRequest, type AgentSimulationResourceRequest,`);
    replace('    const pending = this.dispatch(operation);', `    const readOnly = resource === "circuit" ? isReadOnlyCircuitRequest(request as AgentCircuitRequest)
      : resource === "files" || resource === "session-files" ? isReadOnlyFileRequest(request as AgentFileResourceRequest)
      : resource === "projects" ? isReadOnlyProjectRequest(request as AgentProjectResourceRequest)
      : resource === "simulation" && isReadOnlySimulationRequest(request as AgentSimulationResourceRequest);
    const pending = this.dispatch(operation, readOnly);`);
    replace('  ): Promise<T> {\n    const httpAttempts:', '    readOnly: boolean,\n  ): Promise<T> {\n    const httpAttempts:');
    replace('return operation(session, httpAttempts);\n        });', 'return operation(session, httpAttempts);\n        }, readOnly);');
    replace('error.category === "network" &&', 'readOnly && error.category === "network" &&');
    replace('if (error.code === "EDITOR_OFFLINE" && delay', 'if (readOnly && error.code === "EDITOR_OFFLINE" && delay');
    replace('  ): Promise<T> {\n    let session = await this.ensureSession();',
      '    readOnly = true,\n  ): Promise<T> {\n    let session = await this.ensureSession();');
    replace('        this.session = null;\n        session = await this.ensureSession();',
      '        this.session = null;\n        if (!readOnly) throw error;\n        session = await this.ensureSession();');
  });
  patch('packages/agent-client/src/http-client.ts', replace => {
    replace('if (response.status !== 429 ||', 'if (init.method === "POST" || response.status !== 429 ||');
  });
}

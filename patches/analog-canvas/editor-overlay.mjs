const profile = 'import.meta.env.ICM_NOVOSENSE';
const desktop = 'import.meta.env?.ICM_DESKTOP';
const bridge = names => `import { ${names} } from "../dsh-bridge";\n`;

export function applyEditorOverlay(patch) {
  const edit = (file, transform) => patch(`apps/editor/src/${file}`, transform);
  patch('apps/editor/index.html', replace => {
    replace('/src/main.tsx', '/src/entries/novosense.tsx');
    replace(/    <link rel="manifest"[^>]*>\n/gu, '');
    replace(/    <link rel="apple-touch-icon"[^>]*>\n/gu, '');
    replace(/    <script>[\s\S]*?<\/script>/gu,
      `    <meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self' ws://127.0.0.1:*; img-src 'self' data: blob:; font-src 'self' data:; style-src 'self' 'unsafe-inline'; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'none'" />`);
  });
  const storage = {
    'document/project-workspace.ts': ['analog-canvas-workspaces', 'icm.workspace-window.v1', 'icm.workspace-journal.v1'],
    'document/browser-recovery-store.ts': ['analog-canvas-recovery'],
    'document/recovery-coordinator.ts': ['icm.working-copy.v1'],
    'agent/session-recovery-presence.ts': ['icm.agent-session-recovery.v1'],
    'document/use-project-file-lifecycle.ts': ['icm.restore-after-refresh.v1'],
  };
  for (const [file, keys] of Object.entries(storage)) {
    edit(file, replace => {
      replace(/^/gu, bridge(file === 'document/recovery-coordinator.ts' ? 'storageKey, persistenceEnabled' : 'storageKey'));
      for (const key of keys) replace(`"${key}"`, `storageKey("${key}")`);
      if (file === 'document/recovery-coordinator.ts') {
        replace('      scheduler.flush();\n      await writeChain;', '      if (persistenceEnabled()) scheduler.flush();\n      await writeChain;');
      }
    });
  }
  edit('hosts/native-workspace-restore.ts', replace => {
    replace('workspace ?? (await browserWorkspaceStore().latestElsewhere(windowId))',
      `${profile} ? workspace : workspace ?? (await browserWorkspaceStore().latestElsewhere(windowId))`);
    replace('next.url = "/editor";', 'next.url = window.location.pathname + window.location.search;');
  });
  edit('document/workspace-reopen.ts', replace => {
    replace('if (!openWindows) return null;', `if (${profile} || !openWindows) return null;`);
  });
  edit('app/use-project-tab-sessions.ts', replace => {
    replace(/^/gu, bridge('persistenceEnabled'));
    replace('if (!restoredTabs.value || !restoredNewLink.current)', `if (${profile} || !restoredTabs.value || !restoredNewLink.current)`);
    replace('      workspaceError ||\n      restoredTabs.error ||', '      !persistenceEnabled() ||\n      workspaceError ||\n      restoredTabs.error ||');
  });
  edit('document/use-project-tabs.ts', replace => {
    replace('      const existing = ids.find(', `      if (${profile}) return Promise.resolve(false);
      const existing = ids.find(`);
    replace('    openBackground: (create: () => Session, cloudId?: string | null) => {',
      source => `${source}\n      if (${profile}) return false;`);
  });
  edit('hosts/native-project-request.ts', replace => replace(/^/gu, bridge('instanceFetch as fetch')));
  edit('hosts/native-project-workspace.ts', replace => {
    replace('options: { inTab: true; nativeBinding:', 'options: { inTab?: true; nativeBinding:');
    replace('        applied = await tabs.open(new File([outcome.text], outcome.file.name), {',
      source => `        if (${profile} && tabs.entries().some(({ session }) => session.dirty || session.unsafe || session.file.nativeBinding)) {
          tabs.report("Open the requested file in a new canvas from the workbench.");
          return;
        }
${source}`);
    replace('          inTab: true,', `          ...(${profile} ? {} : { inTab: true as const }),`);
  });
  edit('app/use-native-project-tabs.ts', replace => {
    replace('  const openingLaunchFiles = useRef(false);', `  const openingLaunchFiles = useRef(false);
  const [launchPending, setLaunchPending] = useState<boolean>(!!${profile});`);
    replace('      await refreshNativeFiles();', `      if (!${profile}) await refreshNativeFiles();`);
    replace('        openingLaunchFiles.current ||', `        (${profile} && !launchPending) ||
        openingLaunchFiles.current ||`);
    replace('          await openNativeProject(id);', `          await openNativeProject(id);
          if (${profile}) break;`);
    replace('        openingLaunchFiles.current = false;', `        openingLaunchFiles.current = false;
        setLaunchPending(false);`);
    replace('    recentNativeFiles,\n    nativeBusy,', `    recentNativeFiles,
    launchPending,
    nativeBusy: nativeBusy || launchPending,`);
  });
  edit('app/office-messages.ts', replace => {
    replace('export function isOfficeDialog(): boolean {', `export function isOfficeDialog(): boolean {\n  if (${profile}) return false;`);
  });
  edit('features/netlist-export/rnl-netlist-view.tsx', replace => {
    replace('import { OpenRnlViewerLink } from "./open-rnl-viewer-link";\n', '');
    replace(/        \{externalLinksEnabled !== false \? \(\n          <OpenRnlViewerLink[\s\S]*?\n        \) : null\}\n/gu, '');
  });
  edit('features/editor-shell/reference-panel.tsx', replace => {
    replace(/^/gu, 'import { useLayoutEffect } from "react";\nimport { setDetailsPending } from "../../dsh-bridge";\n');
    replace('  const dirty = textDirty || imageDirty;', `  const dirty = textDirty || imageDirty;
  useLayoutEffect(() => {
    setDetailsPending(open && dirty);
    return () => setDetailsPending(false);
  }, [open, dirty]);`);
    replace('title="Project Info"', 'title="Edit Circuit Info"');
    replace('Close (Project Info in the status bar', 'Close (Edit Circuit Info in the status bar');
    const field = (indent, caption, control) => `${indent}<label className="ns-circuit-field">
${indent}  ${caption}
${control.replace(/^/gmu, '  ')}
${indent}</label>`;
    replace(/^([ \t]*)<input\n[ \t]*className="reference-name"[\s\S]*?\n\1\/>/gmu,
      (control, indent) => field(indent, 'Circuit Name', control));
    replace(/^([ \t]*)<textarea\n[ \t]*className="reference-description"\n[ \t]*data-testid="reference-description"[\s\S]*?\n\1\/>/gmu,
      (control, indent) => field(indent, 'Description', control));
    replace(/^[ \t]*aria-label="Circuit name"\n/gmu, '');
    replace(/^[ \t]*aria-label="Description"\n/gmu, '');
    replace('  const source = gallerySourceOfEntryId(id);', `  if (${profile}) return null;\n  const source = gallerySourceOfEntryId(id);`);
    replace('    if (entry && textDirty) {', `    if (!${profile} && entry && textDirty) {`);
    replace('    if (entry && imageDirty && image) {', `    if (!${profile} && entry && imageDirty && image) {`);
  });
  edit('features/editor-shell/reference-panel.css', replace => {
    replace(/$/gu, `
.reference-panel-about:has(> .ns-circuit-field) {
  max-height: 52%;
  padding: 10px;
  gap: 8px;
}
.ns-circuit-field {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  flex: none;
  gap: 4px;
  font-weight: 600;
}
.ns-circuit-field > :is(.reference-name, .reference-description) {
  min-width: 0;
  padding: 6px 8px;
  border: 1px solid color-mix(in srgb, var(--icm-border-strong), var(--icm-text) 48%);
  border-radius: var(--icm-radius-sm);
  background: color-mix(in srgb, var(--icm-surface-muted), var(--icm-surface) 45%);
  color: var(--icm-text);
  font-weight: 400;
}
.ns-circuit-field > :is(.reference-name, .reference-description):focus {
  border-color: var(--icm-accent);
  outline: 2px solid var(--icm-accent-selection);
  background: var(--icm-surface);
}
:root:not(.light) .ns-circuit-field > :is(.reference-name, .reference-description) {
  border-color: color-mix(in srgb, var(--icm-border-strong), var(--icm-text) 36%);
  background: color-mix(in srgb, var(--icm-surface-muted), var(--icm-surface) 30%);
}
@media (prefers-color-scheme: dark) {
  :root:not(.light) .ns-circuit-field > :is(.reference-name, .reference-description) {
    border-color: color-mix(in srgb, var(--icm-border-strong), #ffffff 28%);
  }
}
`);
  });
  edit('features/editor-shell/editor-statusbar.tsx', replace => {
    replace('? "Close Project Info"', '? "Close Edit Circuit Info"');
    replace('          Project Info\n        </button>', '          Edit Circuit Info\n        </button>');
  });
  edit('app/App.tsx', replace => {
    replace(/import \{ usePowerPointSave \}[^\n]*\nimport \{ useOfficeLink \}[^\n]*\n/gu, '');
    replace(/  const powerPoint = usePowerPointSave\(\{[\s\S]*?(?=  return \(\n    <main className="app-shell">)/gu, '');
    replace('powerPointAction={powerPoint.action ?? office.action}', 'powerPointAction={null}');
    replace('            {powerPoint.notice}\n            {office.notice}\n', '');
    replace(/^/gu, bridge('bindEditor'));
    replace('evaluateSubmissionGates, instanceGroupDisplay', 'instanceGroupDisplay');
    replace(/^[\s\S]+(?=  const simulationUiRequested =)/gu, source =>
      source.replaceAll(desktop, `(${desktop} && !${profile})`));
    replace(`!${desktop} && agentRuntime && browserAgentHost`, `${profile} && agentRuntime && browserAgentHost`);
    replace(`if (!${desktop} && agentRuntime)`, `if (${profile} && agentRuntime)`);
    replace(/            publishToGallery: agentRuntime\.createAgentGalleryPublisher\([\s\S]*?(?=            workspace: \(request\))/gu, '');
    replace('            readRnl: agentRuntime.readRnlBrowser,\n', '');
    replace(`if (!${desktop})\n    agentWorkspaceRef.current`, `if (${profile})\n    agentWorkspaceRef.current`);
    replace(`    !${desktop} &&\n    agentRuntime &&`, `    ${profile} &&\n    agentRuntime &&`);
    replace('    browserAgentSimulationHost &&\n    browserAgentProjectHost', '    browserAgentProjectHost');
    replace('    recentNativeFiles,\n    nativeBusy,', '    recentNativeFiles,\n    launchPending,\n    nativeBusy,');
    replace('  if (import.meta.env.ICM_NOVOSENSE)\n    agentWorkspaceRef.current', `  useLayoutEffect(() => bindEditor({
    currentId: projectTabs.currentId,
    projectId: () => editorDocumentController.project.id,
    activeId: projectTabs.activeId,
    ready: !restoringWorkspace && !launchPending && !!browserAgentHost && !!browserAgentProjectHost && !!browserAgentFileHost,
    launching: launchPending || restoringWorkspace,
    workspace: {
      project: () => editorDocumentController.project,
      sessionId: projectSessionId, store: nativeProjectStore, nativeBinding, savedProjectBaseline,
      hasUnsavedChanges, isDirtyWork, hasUnsafeWork, isSaveInFlight, saveProjectToNative, renameProject,
      openProjectFile, captureFileSession, restoreFileSession,
      busy: saveBusy || nativeBusy || restoringWorkspace || projectTabs.busy,
      hasPendingEdits: () => codeDraftDirty || documentSettingsDraft || currentEditBlocker() !== null ||
        !!replaceGuard || recoveryDialogOpen || simulationSourceBuffer.current?.dirty === true,
    },
    flushNativeWorkspace,
    session: agentSession,
  }));
  if (import.meta.env.ICM_NOVOSENSE)
    agentWorkspaceRef.current`);
  });
  edit('app/use-agent-hosts.ts', replace => {
    replace('  browserAgentSimulationHost,\n  browserAgentProjectHost,', '  browserAgentProjectHost,');
    replace(/  const projectRunHistory = useMemo\([\s\S]*?(?=  const agentWorkspaceRef = useRef<)/gu,
      '  const projectRunHistory = null;\n  const browserAgentSimulationHost = undefined;\n');
    replace('browserAgentSimulationHost: BrowserAgentSimulationHost | null;', 'browserAgentSimulationHost: undefined;');
    replace('      browserAgentSimulationHost &&\n      browserAgentProjectHost', '      browserAgentProjectHost');
    replace('          simulationHost: browserAgentSimulationHost,\n', '');
    replace(/^[\s\S]+$/gu, source => source.replaceAll(desktop, `(${desktop} && !${profile})`));
  });
  edit('app/agent-workspace-requests.ts', replace => {
    replace(/^/gu, bridge('mayDispatch'));
    replace(/import \{ createEmptyProject, createId \}[^\n]*\n/gu, '');
    replace(/import type \{ BrowserAgentSimulationHost \}[^\n]*\n/gu, '');
    replace(/^  EDITOR_PROJECT_TRANSACTION_OPTIONS,\n/gmu, '');
    replace(/import \{ captureProjectSaveSnapshot \}[^\n]*\n/gu, '');
    replace(/import \{\n  applyProjectCopyPlacement,[\s\S]*?from "\.\.\/features\/clipboard\/project-copy";\n/gu, '');
    replace(/import \{ ProjectRunHistory \}[^\n]*\nimport \{ BROWSER_SIMULATION_ENABLED \}[^\n]*\n/gu, '');
    replace(/import \{ DEFAULT_VIEWBOX \}[^\n]*\n/gu, '');
    replace(/createAgentWorkspaceHandler\(\{[\s\S]*?(?=  projectTabs,\n  reviewWorkspaceRef,)/gu, 'createAgentWorkspaceHandler({\n  editorDocumentController,\n');
    replace(/createAgentWorkspaceTargets\(\{[\s\S]*?(?=  projectTabs,\n\}: \{)/gu,
      'createAgentWorkspaceTargets({\n  browserAgentHost, browserAgentFileHost, browserAgentProjectHost,\n');
    replace('async (envelope, targetWorkspaceId)', 'async (envelope)');
    replace('const { copyWorkspaceCell, listWorkspaceProjects, workspaceResponses }', 'const { listWorkspaceProjects, workspaceResponses }');
    replace('  browserAgentSimulationHost: BrowserAgentSimulationHost;', '  browserAgentSimulationHost: undefined;');
    replace('    if (workspaceId === projectTabs.activeId)\n      return {', '    if (workspaceId === projectTabs.currentId() && workspaceId === projectTabs.activeId)\n      return {');
    replace('        simulationHost: browserAgentSimulationHost,\n', '');
    replace(/    const controller = entry.session.controller;\n    const available = [\s\S]*?    return target;\n/gu, '    return null;\n');
    replace(/      const entries = projectTabs.entries\(\);\n      if \(request.action === "list"\)/gu,
      `      if (!mayDispatch(projectTabs.currentId(), editorDocumentController.project.id))
        return fail("INVALID_REQUEST", "Project no longer active");
      const entries = projectTabs.entries().filter(entry => entry.id === projectTabs.currentId());
      if (request.action === "list")`);
    replace(/      if \(request.action === "activate"\) [\s\S]*?(?=    \} catch)/gu,
      '      return fail("INVALID_REQUEST", "Only the approved active Project is available");\n');
  });
  edit('agent/agent-runtime.tsx', replace => {
    replace(/import \{ readRnl,[^\n]*\nimport \{ loadRnlRuntime \}[^\n]*\n/gu, '');
    replace(/export \{ BrowserAgentSimulationHost \}[^\n]*\n/gu, '');
    replace(/export \{\n  adapterReadsPublishAdvice,[\s\S]*?from "\.\/agent-gallery-publish";\n/gu, '');
    replace(/export const readRnlBrowser:[\s\S]*?loadRnlRuntime\);\n/gu, '');
  });
  edit('agent/browser-agent-project-host.ts', replace => {
    replace(/import \{ aiSeatCursor,[^\n]*\n/gu, '');
    replace(/  AgentGalleryEntryReadSchema,[\s\S]*?  type AgentGalleryEntrySummary,\n/gu, '');
    replace(/import \{ planProjectCellImport \}[^\n]*\nimport \{ createBrowserFormalExportSource \}[^\n]*\n/gu, '');
    replace(/import \{ formatProjectFile,[^\n]*\nimport \{ builtInSymbols,[^\n]*\n/gu, '');
    replace('  listCloudProjects,\n', '');
    replace('  loadCloudProjectForCellImport,\n', '');
    replace(/import \{ isRequestFailure, requestFailureOf \}[^\n]*\n/gu, '');
    replace(/import \{ prepareDocumentFormulaArtifacts \}[\s\S]*?(?=export interface BrowserAgentProjectHostOptions)/gu, '');
    replace('import { loadGalleryFeed, type GalleryFeedEntry } from "../gallery-client";\n', '');
    replace(/    if \(request.operation === "components"\) \{[\s\S]*?(?=    if \(request.operation === "read-project-code"\))/gu,
      `    if (request.operation.includes("gallery") || request.operation === "components")
      return this.error(request, "GALLERY_UNAVAILABLE", "Online resources are disabled", "fix-input");
`);
    replace(/    if \(request.operation === "list-projects"\) \{[\s\S]*?(?=  private replaceNetlist\()/gu,
      `    return this.error(request, "CLOUD_UNAVAILABLE", "Cloud Projects are disabled", "fix-input");
  }

`);
    replace(/  private gallerySummary\([\s\S]*?(?=  private stale\()/gu, '');
  });
  edit('agent/browser-agent-file-host.ts', replace => {
    replace(/import \{\n  SimulationFiles,[\s\S]*?from "@icm\/simulation-service\/files";\n/gu, '');
    replace(/import \{ createSimulationProjectFileHost \}[^\n]*\n/gu, '');
    replace(/import \{ simulationFileEngine \}[^\n]*\nimport \{ createBrowserSimulationArtifactStore \}[^\n]*\n/gu, '');
    replace('  readonly simulationFiles: SimulationFiles;\n', '');
    replace(/  setArtifactPublisher\([\s\S]*?(?=  constructor\(private readonly options: BrowserAgentFileHostOptions)/gu, '');
    replace(/    this.simulationFiles = new SimulationFiles\([\s\S]*?\n    \);/gu, '');
    replace(/      case "simulation-input":[\s\S]*?(?=      case "download":)/gu,
      '      case "simulation-input":\n        return this.error(request, "SIMULATION_UNAVAILABLE", "Simulation is disabled");\n');
    replace('    this.simulationFiles.clear();\n', '');
  });
  edit('features/simulation/simulation-executor.ts', replace => {
    replace('  let executor: Promise<Executor> | undefined;',
      `  if (${profile}) return async () => { throw new Error("Simulation is disabled"); };\n  let executor: Promise<Executor> | undefined;`);
  });
  edit('agent/headless-pairing.ts', replace => {
    replace('agentPairingRequested(search: string)', 'agentPairingRequested(_search: string)');
    replace('return new URLSearchParams(search).get("agent") === "pair";', 'return false;');
  });
  edit('agent/workspace-agent.tsx', replace => {
    replace(/import \{\n  AgentPairing,[\s\S]*?from "\.\/headless-pairing";\n/gu, '');
    replace(/  const \[pairing\] = useState\(\(\) =>[\s\S]*?(?=  useLayoutEffect\(\(\) => \{\n    if \(!options\))/gu,
      '  const pairing = null;\n');
    replace('enabled && typeof window !== "undefined" && agentRuntimeNeededOnLoad()',
      `enabled && typeof window !== "undefined" && (${profile} || agentRuntimeNeededOnLoad())`);
  });
  edit('agent/agent-service-options.ts', replace => {
    replace('              "simulation-input",\n', '');
  });
  edit('agent/use-agent-session.ts', replace => {
    replace(/^/gu, bridge('instanceFetch as fetch, bindTransport, mayDispatch, pairingAllowed'));
    replace('import { ArtifactDownloadError } from "@icm/simulation-service/files";\n', '');
    replace(/        live.publishArtifact = async \(ref, text, transfer\) => \{[\s\S]*?(?=        const syncDeadline = )/gu, '');
    replace('grant(AgentSessionScopeSchema.options, operation)',
      'grant(AgentSessionScopeSchema.options.filter(scope => !["simulation.run", "gallery.publish", "components.publish"].includes(scope)), operation)');
    replace('  const newConnection = useCallback(async () => {', `  useLayoutEffect(() => bindTransport({
    revoke: async () => {
      const live = liveRef.current;
      if (live) await control(live, "revoke", AbortSignal.timeout(10_000));
    },
    stop: () => { operationRef.current?.cancel(); detach(); },
  }), [control, detach]);
  const newConnection = useCallback(async () => {
    if (!pairingAllowed(options.project.id)) return;`);
    replace('              (target === null ||', '              (!mayDispatch(parsed.data.workspaceId, options.project.id) || target === null ||');
  });
  edit('app/editor-menus.tsx', replace => {
    replace('          {isOfficeDialog() ? null : (', `          {${profile} || isOfficeDialog() ? null : (`);
    replace('                path: nativeBinding?.path ?? null,', `                path: nativeBinding?.path ?? null,
                bindingId: nativeBinding?.id,`);
  });
  edit('features/editor-shell/file-command-menu.tsx', replace => {
    replace(/^/gu, "import { isWorkbenchEmbedded, requestWorkbenchImport } from '../../dsh-bridge';\n");
    replace('    newProject?(): void;', `    newProject?(): void;
    bindingId?: string | undefined;
    save?(): void;
    editDetails?: (() => void) | undefined;
    revert?: (() => void) | undefined;
    recover?: (() => void) | undefined;
    children?: ReactNode;`);
    replace(/  const commands = \(\n    <>[\s\S]*?(?=      <div>\n        <CommandSubmenu\n          id="file-import-options")/gu,
      head => `${head.replace('const commands = (', `const originalCommands = ${profile} ? null : (`)}    </>\n  );\n  const transfers = (\n    <>\n`);
    replace('      {canRevert ? (', `    </>
  );
  const commands = ${profile} && nativeFiles && NativeFileCommands ? (
    <NativeFileCommands {...nativeFiles} save={onSave} editDetails={onOpenInfo}
      revert={canRevert ? onRevert : undefined} recover={hasRecoverySessions ? onOpenRecovery : undefined}>
      {transfers}
    </NativeFileCommands>
  ) : (
    <>
      {originalCommands}
      {transfers}
      {canRevert ? (`);
    replace(
      `          <label
            className="file-import"
            tabIndex={0}
            onKeyDown={activateFileLabel}
          >
            Project File…
            <input
              ref={projectInputRef}
              data-testid="project-file"
              type="file"
              accept=".json,.icproj.json,application/json"
              onChange={(event) =>
                onImportProject(takeChosenFiles(event.currentTarget)[0] ?? null)
              }
            />
          </label>`,
      `          {${profile} ? null : (
          <label
            className="file-import"
            tabIndex={0}
            onKeyDown={activateFileLabel}
          >
            Project File…
            <input
              ref={projectInputRef}
              data-testid="project-file"
              type="file"
              accept=".json,.icproj.json,application/json"
              onChange={(event) =>
                onImportProject(takeChosenFiles(event.currentTarget)[0] ?? null)
              }
            />
          </label>
          )}`
    );
    replace(
      `          <label
            className="file-import"
            tabIndex={0}
            onKeyDown={activateFileLabel}
          >
            SPICE / SCS…`,
      `          <label
            className="file-import"
            tabIndex={0}
            onClick={(event) => {
              if (!${profile} || !isWorkbenchEmbedded()) return;
              event.preventDefault();
              setOpenSubmenu(null);
              void requestWorkbenchImport({
                accept: [".spi", ".cir", ".sp", ".scs", ".inc", ".lib"],
                multiple: true,
                label: "SPICE / SCS",
              }).then((res) => {
                if (res?.status === "selected" && res.files.length) onImportSpice(res.files);
              }).catch(() => undefined);
            }}
            onKeyDown={activateFileLabel}
          >
            SPICE / SCS…`
    );
    replace(
      `          <label
            className="file-import"
            tabIndex={0}
            onKeyDown={activateFileLabel}
          >
            Cadence SPICE (\`!\` globals)…`,
      `          <label
            className="file-import"
            tabIndex={0}
            onClick={(event) => {
              if (!${profile} || !isWorkbenchEmbedded()) return;
              event.preventDefault();
              setOpenSubmenu(null);
              void requestWorkbenchImport({
                accept: [".spi", ".cir", ".sp", ".scs", ".inc", ".lib"],
                multiple: true,
                label: "Cadence SPICE",
              }).then((res) => {
                if (res?.status === "selected" && res.files.length) onImportSpice(res.files, "cadence-bang");
              }).catch(() => undefined);
            }}
            onKeyDown={activateFileLabel}
          >
            Cadence SPICE (\`!\` globals)…`
    );
    replace(
      `              <label
                className="file-import"
                key={id}
                tabIndex={0}
                onKeyDown={activateFileLabel}
              >
                {label}`,
      `              <label
                className="file-import"
                key={id}
                tabIndex={0}
                onClick={(event) => {
                  if (!${profile} || !isWorkbenchEmbedded()) return;
                  event.preventDefault();
                  setOpenSubmenu(null);
                  void requestWorkbenchImport({
                    accept: [".spi", ".cir", ".sp", ".scs", ".inc", ".lib", ".rnl"],
                    multiple: true,
                    label,
                  }).then((res) => {
                    if (res?.status === "selected" && res.files.length) onImportRnl(res.files, appearance);
                  }).catch(() => undefined);
                }}
                onKeyDown={activateFileLabel}
              >
                {label}`
    );
    replace(
      `        <CommandSubmenu
          id="file-export-options"
          title="Export"`,
      `        <CommandSubmenu
          id="file-export-options"
          title={${profile} ? "Save As" : "Export"}`
    );
    replace('if (event.currentTarget.open) nativeFiles?.refresh();', `if (!${profile} && event.currentTarget.open) nativeFiles?.refresh();`);
  });
  edit('app/editor-app-chrome.tsx', replace => {
    replace('            onOpen={() => fileCommands.nativeFiles?.refresh()}\n', '');
    replace('"Analog Canvas desktop preview"', '"Analog Canvas"');
    replace('"Desktop preview · Save projects to local files"', '"Analog Canvas"');
    replace(/          \) : \(\n            <span title="Save updates a local Project\.[\s\S]*?          <div className="tokenzhang-credit">[\s\S]*?          <\/div>\n/gu,
      '          ) : null}\n');
    replace('      {projectTabs}', `      {${profile} ? null : projectTabs}`);
    replace(
      `          {agentAction ? (
            <button
              type="button"
              className="app-action app-action-agent"
              data-testid="open-agent"
              data-connection={agentAction.connection ?? undefined}
              title={agentAction.label}
              aria-label="Agent"
              onClick={() => {
                dismissOpenCommandMenus();
                agentAction.execute();
              }}
            >`,
      `          {agentAction ? (${profile} ? (
            <span
              className="app-action app-action-agent ns-agent-badge"
              data-testid="agent-status-badge"
              data-connected={agentAction.connection === "live" ? "true" : "false"}
              title={agentAction.connection === "live" ? "已连接" : "未连接"}
              aria-label={agentAction.connection === "live" ? "Agent：已连接" : "Agent：未连接"}
            >
              <span className="ns-agent-dot" aria-hidden="true" />
              <span className="app-action-label">Agent</span>
            </span>
          ) : (
            <button
              type="button"
              className="app-action app-action-agent"
              data-testid="open-agent"
              data-connection={agentAction.connection ?? undefined}
              title={agentAction.label}
              aria-label="Agent"
              onClick={() => {
                dismissOpenCommandMenus();
                agentAction.execute();
              }}
            >`,
    );
    replace(
      `              {agentAction.connection ? (
                <span className="app-action-light" aria-hidden="true" />
              ) : null}
            </button>
          ) : null}`,
      `              {agentAction.connection ? (
                <span className="app-action-light" aria-hidden="true" />
              ) : null}
            </button>
          )) : null}`,
    );
  });
  edit('styles.css', replace => {
    replace(
      /$/gu,
      `\n.project-menu .ns-file-location {
  display: block;
  margin-top: 4px;
  padding: 8px;
  border-top: 1px solid var(--icm-border);
  overflow-wrap: anywhere;
  white-space: normal;
  text-transform: none;
  letter-spacing: normal;
  line-height: 1.5;
}
.ns-file-dialog {
  overflow-wrap: anywhere;
  line-height: 1.5;
}
.ns-file-dialog header { margin-bottom: 1rem; }
.ns-file-dialog form label {
  width: 100%;
  flex-wrap: wrap;
}
.ns-file-dialog form input { flex: 1; min-width: 8rem; max-width: 100%; }
.ns-file-dialog form p { margin: 0; }
.ns-agent-badge {
  cursor: default;
  user-select: none;
  gap: 6px;
  pointer-events: auto;
}
.ns-agent-badge:hover {
  background: transparent;
}
.ns-agent-badge[data-connected="false"] {
  opacity: 0.72;
}
.ns-agent-badge .ns-agent-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  flex-shrink: 0;
  background: #94a3b8;
}
.ns-agent-badge[data-connected="true"] {
  border-color: color-mix(in srgb, #22c55e 45%, transparent);
}
.ns-agent-badge[data-connected="true"] .ns-agent-dot {
  background: #22c55e;
  box-shadow: 0 0 0 3px color-mix(in srgb, #22c55e 28%, transparent);
  animation: ns-agent-breathe 2.2s ease-in-out infinite;
}
@keyframes ns-agent-breathe {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: 0.42; transform: scale(0.88); }
}
@media (prefers-reduced-motion: reduce) {
  .ns-agent-badge[data-connected="true"] .ns-agent-dot { animation: none; }
}
`,
    );
  });
}

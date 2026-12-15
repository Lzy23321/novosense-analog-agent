import { flushSync } from 'react-dom';
import { sameProjectContent } from './document/project-session-lifecycle';
import type { useProjectFileLifecycle } from './document/use-project-file-lifecycle';
import type { NativeProjectStore } from './hosts/native-project-store';
import type { CircuitProject } from '@icm/model';

export interface EditorLiveState {
  projectTitle: string;
  filePath: string | null;
  dirty: boolean;
  unsafe: boolean;
  busy: boolean;
  pendingEdits: boolean;
  bound: boolean;
  sequence: number;
}

export interface EditorSaveResult {
  status: 'saved' | 'conflict' | 'failed' | 'pending-edits' | 'busy' | 'cancelled';
  message?: string;
  warning?: string;
  filePath?: string | null;
  projectTitle?: string | null;
  dirty: boolean;
}

export type WorkspacePorts = Pick<ReturnType<typeof useProjectFileLifecycle>,
  'nativeBinding' | 'savedProjectBaseline' | 'hasUnsavedChanges' | 'isDirtyWork' | 'hasUnsafeWork' |
  'isSaveInFlight' | 'saveProjectToNative' | 'openProjectFile' | 'captureFileSession' | 'restoreFileSession'> & {
  project(): CircuitProject;
  sessionId: string;
  renameProject(name: string): void;
  hasPendingEdits(): boolean;
  busy: boolean;
  store: NativeProjectStore | undefined;
};

export function createWorkspace(publish: (state: EditorLiveState) => void) {
  let ports: WorkspacePorts | undefined;
  let previous: EditorLiveState | undefined;
  let detailsPending = false;
  let restoring = false;
  let saving = false;
  const listeners = new Set<() => void>();

  function current() {
    if (!ports) throw new Error('Editor not ready');
    return ports;
  }

  function inspect(): EditorLiveState {
    const live = current();
    const pendingEdits = detailsPending || live.hasPendingEdits();
    const filePath = live.nativeBinding?.path ?? null;
    const fields = {
      projectTitle: live.project().name, filePath, bound: !!filePath,
      dirty: pendingEdits || live.hasUnsavedChanges() || live.isDirtyWork(),
      unsafe: pendingEdits || live.hasUnsafeWork(),
      busy: saving || restoring || live.busy || live.isSaveInFlight(), pendingEdits,
    };
    if (previous && (Object.keys(fields) as (keyof typeof fields)[]).every(key => previous?.[key] === fields[key]))
      return previous;
    previous = { ...fields, sequence: (previous?.sequence ?? Date.now()) + 1 };
    publish(previous);
    return previous;
  }

  function committed(test: (live: WorkspacePorts) => boolean): Promise<void> {
    if (test(current())) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const check = () => {
        if (ports && !test(ports)) return;
        clearTimeout(deadline);
        listeners.delete(check);
        if (ports) resolve();
        else reject(new Error('Editor disconnected'));
      };
      const deadline = window.setTimeout(() => {
        listeners.delete(check);
        reject(new Error('Editor did not acknowledge the file change'));
      }, 5000);
      listeners.add(check);
    });
  }

  async function save(projectName?: string): Promise<EditorSaveResult> {
    const initial = inspect();
    if (initial.pendingEdits) return { status: 'pending-edits', dirty: true };
    if (initial.busy) return { status: 'busy', dirty: true };
    const name = projectName?.trim();
    const { sessionId } = current();
    saving = true;
    try {
      inspect();
      if (name && name !== initial.projectTitle) {
        flushSync(() => current().renameProject(name));
        if (current().sessionId !== sessionId || current().project().name !== name)
          return { status: 'failed', message: 'Project was not renamed', dirty: true };
      }
      const outcome = await current().saveProjectToNative();
      if (outcome.status !== 'saved') return { ...outcome, dirty: true };
      await committed(live => live.sessionId !== sessionId || (
        live.nativeBinding?.id === outcome.file.id && live.nativeBinding.revision === outcome.file.revision &&
        live.nativeBinding.path === outcome.file.path && !!live.savedProjectBaseline && !live.busy
      ));
      const live = current();
      const state = inspect();
      if (live.sessionId !== sessionId || !live.savedProjectBaseline)
        return { status: 'failed', message: 'Project changed while saving', dirty: true };
      return {
        status: 'saved', filePath: state.filePath, projectTitle: state.projectTitle,
        dirty: state.dirty || state.unsafe || !sameProjectContent(live.savedProjectBaseline.project, live.project()),
        ...(outcome.warning ? { warning: outcome.warning } : {}),
      };
    } catch (error) {
      return { status: 'failed', message: String(error), dirty: true };
    } finally {
      saving = false;
      if (ports) inspect();
    }
  }

  async function restoreVersion(id: string, version: string, expectedText: string) {
    const state = inspect();
    const { store, nativeBinding, sessionId } = current();
    if (!store || nativeBinding?.id !== id || state.dirty || state.unsafe || state.busy)
      throw new Error('Save or finish current edits before restoring');
    restoring = true;
    try {
      inspect();
      const { libraryCommand } = await import('./hosts/native-project-library');
      await store.release(id);
      let rebound = false;
      try {
        try {
          await libraryCommand('library-action', { id, action: 'restore-version', version, expectedText });
        } finally {
          const result = await store.open(id);
          if (result.status !== 'opened')
            throw new Error(result.status === 'cancelled' ? 'Reopening cancelled' : result.message);
          try {
            const live = current();
            if (live.sessionId !== sessionId || inspect().unsafe || result.file.path !== nativeBinding.path)
              throw new Error('Project changed while restoring');
            rebound = await live.openProjectFile(new File([result.text], result.file.name), { nativeBinding: result.file });
            if (!rebound) throw new Error('Unable to reload the saved project');
            await committed(next => next.nativeBinding?.id === result.file.id);
          } finally {
            if (!rebound) await store.release(result.file.id);
          }
        }
      } finally {
        if (!rebound && ports?.sessionId === sessionId) {
          ports.restoreFileSession({ ...ports.captureFileSession(), nativeBinding: null, savedBaseline: null, persistenceState: 'dirty' });
        }
      }
    } finally {
      restoring = false;
      if (ports) inspect();
    }
  }

  return {
    inspect, save, restoreVersion,
    restoring: () => restoring,
    bind(next: WorkspacePorts) {
      ports = next;
      inspect();
      for (const check of listeners) check();
    },
    setDetailsPending(pending: boolean) {
      detailsPending = pending;
      if (ports) inspect();
    },
    disconnect() {
      ports = undefined;
      for (const check of listeners) check();
    },
  };
}

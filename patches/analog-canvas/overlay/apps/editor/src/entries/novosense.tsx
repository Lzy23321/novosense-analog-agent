// Disable Zod v4 Function("") JIT probe before dynamic imports so Firefox strict CSP logs zero errors.
const zodHost = globalThis as { __zod_globalConfig?: { jitless?: boolean } };
zodHost.__zod_globalConfig = Object.assign(zodHost.__zod_globalConfig ?? {}, { jitless: true });

import { createRoot } from 'react-dom/client';
import { connectControl, registerWorkspaceFactory } from '../dsh-bridge';
import { createWorkspace } from '../novosense-workspace';
import '../styles.css';

const container = document.getElementById('root');
if (!container) throw new Error('Missing editor root');

registerWorkspaceFactory(createWorkspace);
connectControl(container, async (editorInstanceId, owned) => {
  const { workspaceWindowId } = await import('../document/project-workspace');
  if (!owned()) return;
  workspaceWindowId(editorInstanceId);
  const [{ App }, { EditorErrorBoundary }, { createNovosenseEditorServices }] = await Promise.all([
    import('../app/App'), import('../components/editor-error-boundary'), import('../services/novosense-editor-services'),
  ]);
  if (!owned()) return;
  const root = createRoot(container);
  root.render(<EditorErrorBoundary><App services={createNovosenseEditorServices()} /></EditorErrorBoundary>);
  return () => root.unmount();
});

import type { EditorServices } from './editor-services';
import { browserExportDelivery } from '../hosts/browser-export-delivery';
import { NativeFileCommands } from '../hosts/native-file-commands';
import { NativeProjectHome } from '../hosts/native-project-home';
import { createNativeProjectStore } from '../hosts/native-project-store';
import { restoreNativeWorkspace } from '../hosts/native-workspace-restore';

export function createNovosenseEditorServices(): EditorServices {
  return {
    restoreWorkspace: restoreNativeWorkspace,
    identity: null,
    projectStore: null,
    nativeProjectStore: createNativeProjectStore(),
    NativeFileCommands,
    NativeProjectHome,
    capabilities: { community: false, localComponents: true, agent: true, simulation: false, externalLinks: false },
    exportDelivery: browserExportDelivery,
  };
}

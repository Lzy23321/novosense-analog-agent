import type { EditorServices } from './editor-services';
import type { EditorExportDelivery, ExportFile } from '../hosts/export-delivery';
import { browserExportDelivery } from '../hosts/browser-export-delivery';
import { requestWorkbenchExport } from '../dsh-bridge';
import { NovosenseFileCommands } from '../novosense-file-commands';
import { createNativeProjectStore } from '../hosts/native-project-store';
import { restoreNativeWorkspace } from '../hosts/native-workspace-restore';

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error('Failed to encode export file'));
    reader.onload = () => {
      const value = typeof reader.result === 'string' ? reader.result : '';
      const comma = value.indexOf(',');
      resolve(comma >= 0 ? value.slice(comma + 1) : '');
    };
    reader.readAsDataURL(blob);
  });
}

const novosenseExportDelivery: EditorExportDelivery = {
  async deliverFile(file: ExportFile) {
    const blob = new Blob([file.bytes], { type: file.mediaType });
    const bytesBase64 = await blobToBase64(blob);
    const handled = await requestWorkbenchExport({
      suggestedName: file.suggestedName,
      mediaType: file.mediaType,
      bytesBase64,
    });
    if (handled) return { status: handled.status };
    return browserExportDelivery.deliverFile(file);
  },
  copyText: browserExportDelivery.copyText,
};

export function createNovosenseEditorServices(): EditorServices {
  return {
    restoreWorkspace: restoreNativeWorkspace,
    identity: null,
    projectStore: null,
    nativeProjectStore: createNativeProjectStore(),
    NativeFileCommands: NovosenseFileCommands,
    capabilities: { community: false, localComponents: true, agent: true, simulation: false, externalLinks: false },
    exportDelivery: novosenseExportDelivery,
  };
}

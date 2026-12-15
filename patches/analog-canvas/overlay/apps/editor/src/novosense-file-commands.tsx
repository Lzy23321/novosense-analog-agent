import { MAX_PROJECT_NAME_LENGTH, ProjectWriteNameSchema } from '@icm/model';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { requestWorkbenchAction } from './dsh-bridge';
import { useBridgeEnv } from './novosense-bridge-hook';
import type { FileCommandMenuProps } from './features/editor-shell/file-command-menu';
import { NovosenseAboutDialog } from './novosense-about-dialog';
import { NovosenseHistoryDialog } from './novosense-history-dialog';
import './hosts/native-dialog.css';

type Dialog = 'save-as' | 'history' | 'about' | 'workbench';

export function NovosenseFileCommands(files: NonNullable<FileCommandMenuProps['nativeFiles']>) {
  const { defaultLibraryPath } = useBridgeEnv();
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [name, setName] = useState('');
  const modal = useRef<HTMLDialogElement>(null);
  const parsed = ProjectWriteNameSchema.safeParse(name);
  const library = defaultLibraryPath || 'Default project library';
  const destination = `${library.replace(/\/$/u, '')}/${parsed.success ? parsed.data : 'Project name'}/`;
  const shortPath = (value: string) => {
    const parts = value.split('/').filter(Boolean);
    return parts.length > 2 ? `…/${parts.slice(-2).join('/')}` : value;
  };
  const locationFull = files.path ? `Current file: ${files.path}` : `Default save path: ${library}`;
  const locationShort = files.path ? `Current file: ${shortPath(files.path)}` : `Default save path: ${shortPath(library)}`;
  const titles: Record<Dialog, string> = {
    'save-as': 'Copy to New Canvas',
    history: 'Version History',
    about: 'About & Licenses',
    workbench: 'Return to Workbench',
  };
  const workbench = (type: 'new-canvas' | 'open-project') => {
    if (!requestWorkbenchAction(type)) setDialog('workbench');
  };
  const close = () => setDialog(null);
  useEffect(() => {
    document.title = `${files.projectName} — Analog Canvas`;
  }, [files.projectName]);
  useEffect(() => {
    if (dialog) modal.current?.showModal();
  }, [dialog]);

  return <>
    <button type="button" onClick={() => workbench('new-canvas')}>New Canvas</button>
    <button type="button" onClick={() => workbench('open-project')}>Open Project…</button>
    <button type="button" data-testid="save-cloud-project" disabled={files.busy} onClick={files.save} aria-keyshortcuts="Control+s">
      Save <kbd aria-hidden="true">Ctrl+S</kbd>
    </button>
    <button type="button" aria-haspopup="dialog" disabled={files.busy} onClick={() => {
      setName(files.projectName);
      setDialog('save-as');
    }}>Copy to New Canvas…</button>
    <button type="button" aria-haspopup="dialog" onClick={files.editDetails}>Edit Circuit Info</button>
    <button type="button" aria-haspopup="dialog" disabled={!files.path || !files.bindingId || files.busy}
      onClick={() => setDialog('history')}>Version History…</button>
    {files.revert && <button type="button" disabled={files.busy} onClick={files.revert}>Revert to Last Saved</button>}
    {files.children}
    {files.recover && <button type="button" onClick={files.recover}>Recover Unsaved Work…</button>}
    <button type="button" aria-haspopup="dialog" onClick={() => setDialog('about')}>About & Licenses</button>
    <span className="command-group-label ns-file-location" data-testid="native-file-location" title={locationFull}>{locationShort}</span>
    {dialog && createPortal(
      <dialog ref={modal} aria-labelledby="ns-file-title" onCancel={close}
        className={`native-dialog ns-file-dialog ${dialog === 'history' ? 'native-library-dialog' : 'native-save-dialog'}`}
        onKeyDown={event => event.stopPropagation()} onClick={event => event.stopPropagation()}>
        <header>
          <h2 id="ns-file-title">{titles[dialog]}</h2>
          <button type="button" onClick={close}>Close</button>
        </header>
        {dialog === 'workbench' && <p>Switch back to the workbench to open a project or create a new canvas tab.</p>}
        {dialog === 'about' && <NovosenseAboutDialog />}
        {dialog === 'history' && <NovosenseHistoryDialog id={files.bindingId} busy={files.busy} dirty={!!files.revert} onClose={close} />}
        {dialog === 'save-as' && <form onSubmit={event => {
          event.preventDefault();
          if (!parsed.success || files.busy) return;
          files.saveAs({ name: parsed.data, intoLibrary: true });
          close();
        }}>
          <p>The original project keeps its last saved content, and this canvas switches to the new copy.</p>
          <label>Project name
            <input autoFocus maxLength={MAX_PROJECT_NAME_LENGTH} value={name} aria-invalid={!parsed.success}
              onChange={event => setName(event.target.value)} />
          </label>
          {!parsed.success && <p role="alert">Enter a valid project name.</p>}
          <p title={destination}>Save path: <code>{destination}</code></p>
          <div className="native-library-toolbar">
            <button type="submit" disabled={!parsed.success || files.busy}>Copy to New Canvas</button>
            <button type="button" onClick={close}>Cancel</button>
          </div>
        </form>}
      </dialog>,
      document.body,
    )}
  </>;
}

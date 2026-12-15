import { useEffect, useMemo, useState } from 'react';
import { parseProject } from '@icm/project-protocol';
import { VersionHistoryComparison } from './components/version-history-comparison';
import { libraryCommand, type ProjectHistoryListing } from './hosts/native-project-library';
import { restoreVersion } from './dsh-bridge';
import './components/version-history-dialog.css';

type HistoryProps = { id: string | undefined; busy: boolean; dirty: boolean; onClose(): void };

export function NovosenseHistoryDialog({ id, busy, dirty, onClose }: HistoryProps) {
  const [history, setHistory] = useState<ProjectHistoryListing>();
  const [selected, setSelected] = useState('');
  const [error, setError] = useState('');
  const [working, setWorking] = useState(false);
  const [branched, setBranched] = useState(false);
  const [confirm, setConfirm] = useState(false);

  useEffect(() => {
    if (!id) return;
    let active = true;
    setHistory(undefined);
    setConfirm(false);
    void libraryCommand('history', { id }).then(listing => {
      if (!active) return;
      setHistory(listing);
      setSelected(listing.versions[0]?.id ?? '');
    }, reason => { if (active) setError(String(reason)); });
    return () => { active = false; };
  }, [id]);

  const comparison = useMemo(() => {
    const version = history?.versions.find(item => item.id === selected);
    if (!version || !history) return null;
    try {
      return { before: parseProject(version.text), after: parseProject(history.currentText) };
    } catch (reason) {
      return { error: String(reason) };
    }
  }, [history, selected]);

  async function apply(restore: boolean) {
    if (!id || !history || !selected || busy || working) return;
    setWorking(true);
    setError('');
    setBranched(false);
    try {
      if (restore) {
        await restoreVersion(id, selected, history.currentText);
        onClose();
      } else {
        await libraryCommand('library-action', { action: 'branch-version', id, version: selected });
        setBranched(true);
      }
    } catch (reason) {
      setError(String(reason));
    } finally {
      setWorking(false);
      setConfirm(false);
    }
  }

  return <section aria-busy={working}>
    {error && <p role="alert">{error}</p>}
    {!id ? <p>File disconnected. Use Save As to keep the current project.</p>
      : !history ? !error && <p>Loading versions…</p>
      : !history.versions.length ? <p>No earlier saved versions yet.</p>
      : <>
        <div className="native-library-toolbar">
          <select aria-label="Saved version" value={selected} disabled={working}
            onChange={event => { setSelected(event.target.value); setBranched(false); setConfirm(false); }}>
            {history.versions.map(version => <option key={version.id} value={version.id}>
              {new Date(version.savedAt).toLocaleString()}
            </option>)}
          </select>
          <button type="button" disabled={working || busy || dirty} onClick={() => setConfirm(true)}>
            Restore This Version…
          </button>
          <button type="button" disabled={working || busy} onClick={() => void apply(false)}>
            Create Branch Copy
          </button>
        </div>
        {dirty && <p>Save or revert current changes before restoring a previous version.</p>}
        {confirm && <div className="native-library-toolbar">
          <span>Replace the saved file and reload this canvas?</span>
          <button type="button" disabled={working || busy || dirty} onClick={() => void apply(true)}>Restore</button>
          <button type="button" disabled={working} onClick={() => setConfirm(false)}>Cancel</button>
        </div>}
        {branched && <p role="status">Branch copy created in the default project library.</p>}
        {comparison && ('error' in comparison ? <p role="alert">{comparison.error}</p>
          : <VersionHistoryComparison key={selected} before={comparison.before} after={comparison.after} />)}
      </>}
  </section>;
}

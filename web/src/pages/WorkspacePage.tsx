import { useCallback, useEffect, useRef, useState } from 'react';
import { api, DocItem, formatBytes, formatDate, json, precheckFile, uploadFile } from '../api';
import { useSession } from '../session';
import { Confirm, downloadUrl, errorText, useToast } from '../ui';
import DocumentPanel from '../components/DocumentPanel';

interface ListResponse {
  items: DocItem[];
  total: number;
  canCreate: boolean;
}

export default function WorkspacePage({ view }: { view: 'active' | 'trashed' }) {
  const { me, refresh: refreshMe } = useSession();
  const toast = useToast();
  const [q, setQ] = useState('');
  const [debouncedQ, setDebouncedQ] = useState('');
  const [type, setType] = useState('');
  const [data, setData] = useState<ListResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [openDoc, setOpenDoc] = useState<DocItem | null>(null);
  const [confirm, setConfirm] = useState<null | { text: string; label: string; danger?: boolean; run: () => Promise<void> }>(null);
  const [upload, setUpload] = useState<{ name: string; pct: number } | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedQ(q), 250);
    return () => clearTimeout(t);
  }, [q]);

  // "Documents" shows active documents plus tombstones of trashed ones you had access to;
  // "Trash" shows only trashed documents.
  const status = view === 'active' ? 'all' : 'trashed';

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams({ status });
      if (debouncedQ) params.set('q', debouncedQ);
      if (type) params.set('type', type);
      setData(await api<ListResponse>(`/documents?${params}`));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setLoading(false);
    }
  }, [status, debouncedQ, type]);

  useEffect(() => {
    void load();
  }, [load, me?.role]);

  /** After any refused action, re-sync role + list: permissions may have changed under us. */
  const onActionError = (err: unknown) => {
    toast('error', errorText(err));
    void refreshMe();
    void load();
  };

  const onPickFile = async (file: File | undefined) => {
    if (fileInput.current) fileInput.current.value = '';
    if (!file) return;
    setUploadError(null);
    const problem = precheckFile(file);
    if (problem) {
      setUploadError(problem);
      return;
    }
    setUpload({ name: file.name, pct: 0 });
    try {
      await uploadFile('/documents', file, (pct) => setUpload({ name: file.name, pct }));
      toast('ok', `Uploaded ${file.name}`);
      await load();
    } catch (err) {
      setUploadError(errorText(err));
      void refreshMe();
    } finally {
      setUpload(null);
    }
  };

  const act = (text: string, label: string, run: () => Promise<void>, danger = false) => setConfirm({ text, label, run, danger });

  const items = data?.items ?? [];

  return (
    <div>
      <div className="page-head">
        <div>
          <h1>{view === 'active' ? 'Documents' : 'Trash'}</h1>
          <p className="muted">
            {view === 'active'
              ? 'Documents you own or that were shared with you.'
              : 'Trashed documents are removed permanently 7 days after deletion.'}
          </p>
        </div>
        {view === 'active' && data?.canCreate && (
          <div>
            <input ref={fileInput} type="file" accept=".pdf,.csv,.txt" hidden onChange={(e) => void onPickFile(e.target.files?.[0])} />
            <button className="btn primary" disabled={!!upload} onClick={() => fileInput.current?.click()}>
              ⬆ Upload document
            </button>
          </div>
        )}
      </div>

      {upload && (
        <div className="card upload-progress">
          Uploading <b>{upload.name}</b>
          <div className="progress">
            <div style={{ width: `${upload.pct}%` }} />
          </div>
        </div>
      )}
      {uploadError && (
        <div className="alert error" role="alert">
          {uploadError} <button className="link" onClick={() => setUploadError(null)}>Dismiss</button>
        </div>
      )}

      <div className="toolbar">
        <input className="search" placeholder="Search by filename…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search by filename" />
        <select value={type} onChange={(e) => setType(e.target.value)} aria-label="Filter by type">
          <option value="">All types</option>
          <option value="pdf">PDF</option>
          <option value="csv">CSV</option>
          <option value="txt">TXT</option>
        </select>
        <span className="muted small count">{data ? `${data.total} document${data.total === 1 ? '' : 's'}` : ''}</span>
      </div>

      {loading && !data ? (
        <div className="state"><div className="spinner" /> Loading documents…</div>
      ) : error ? (
        <div className="state error">
          {error} <button className="btn sm" onClick={() => void load()}>Retry</button>
        </div>
      ) : items.length === 0 ? (
        <div className="state empty">
          {debouncedQ || type
            ? 'No documents match your search.'
            : view === 'active'
              ? data?.canCreate
                ? 'No documents yet. Upload a PDF, CSV or TXT file to get started.'
                : 'Nothing has been shared with you yet.'
              : 'Trash is empty.'}
        </div>
      ) : (
        <div className={`card table-card ${loading ? 'dim' : ''}`}>
          <table className="doc-table">
            <thead>
              <tr>
                <th>Name</th>
                <th>Type</th>
                <th className="hide-sm">Owner</th>
                <th className="hide-sm">Size</th>
                <th className="hide-sm">{view === 'trashed' ? 'Deleted' : 'Updated'}</th>
                <th className="right">Actions</th>
              </tr>
            </thead>
            <tbody>
              {items.map((d) => (
                <tr key={d.id} className={d.trashed ? 'trashed' : ''}>
                  <td>
                    <div className="fname">{d.filename}</div>
                    {d.trashed && (
                      <div className="small muted">
                        🗑 Deleted by {d.deletedBy?.name ?? 'unknown'} on {formatDate(d.deletedAt)}
                        {d.purgeAt && <> · permanently removed {formatDate(d.purgeAt)}</>}
                      </div>
                    )}
                    {!d.trashed && d.myAccess && d.myAccess !== 'owner' && d.myAccess !== 'admin' && (
                      <div className="small muted">Shared with you · can {d.myAccess}</div>
                    )}
                  </td>
                  <td><span className={`badge type-${d.type}`}>{d.type.toUpperCase()}</span></td>
                  <td className="hide-sm">{d.owner?.name ?? '—'}</td>
                  <td className="hide-sm nowrap">{formatBytes(d.size)}</td>
                  <td className="hide-sm nowrap">{formatDate(d.trashed ? d.deletedAt : d.updatedAt)}</td>
                  <td className="right actions">
                    {d.permissions.canView && (
                      <button
                        className="btn sm"
                        onClick={() => downloadUrl(`/api/documents/${d.id}/download`, d.filename).catch(onActionError)}
                      >
                        Download
                      </button>
                    )}
                    {d.permissions.canView && !d.trashed && (
                      <button className="btn sm" onClick={() => setOpenDoc(d)}>
                        {d.permissions.canShare ? 'Manage' : 'Details'}
                      </button>
                    )}
                    {d.permissions.canView && d.trashed && (
                      <button className="btn sm" onClick={() => setOpenDoc(d)}>Versions</button>
                    )}
                    {d.permissions.canDelete && (
                      <button
                        className="btn sm danger-outline"
                        onClick={() =>
                          act(`Move "${d.filename}" to the trash? People it is shared with will see that you deleted it.`, 'Move to trash', async () => {
                            try {
                              await api(`/documents/${d.id}`, json('DELETE'));
                              toast('ok', `Moved ${d.filename} to trash`);
                            } catch (err) {
                              onActionError(err);
                            }
                            await load();
                          })
                        }
                      >
                        Delete
                      </button>
                    )}
                    {d.permissions.canRestore && (
                      <button
                        className="btn sm"
                        onClick={async () => {
                          try {
                            await api(`/documents/${d.id}/restore`, json('POST'));
                            toast('ok', `Restored ${d.filename}`);
                          } catch (err) {
                            onActionError(err);
                          }
                          await load();
                        }}
                      >
                        Restore
                      </button>
                    )}
                    {d.permissions.canPurge && (
                      <button
                        className="btn sm danger"
                        onClick={() =>
                          act(`Permanently delete "${d.filename}" and all its versions? This cannot be undone.`, 'Delete forever', async () => {
                            try {
                              await api(`/documents/${d.id}/permanent`, json('DELETE'));
                              toast('ok', `Permanently deleted ${d.filename}`);
                            } catch (err) {
                              onActionError(err);
                            }
                            await load();
                          }, true)
                        }
                      >
                        Delete forever
                      </button>
                    )}
                    {d.tombstone && <span className="small muted">No access while in trash</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {openDoc && (
        <DocumentPanel
          docId={openDoc.id}
          onClose={() => {
            setOpenDoc(null);
            void load();
          }}
          onError={onActionError}
        />
      )}
      {confirm && (
        <Confirm text={confirm.text} confirmLabel={confirm.label} danger={confirm.danger} onConfirm={confirm.run} onClose={() => setConfirm(null)} />
      )}
    </div>
  );
}

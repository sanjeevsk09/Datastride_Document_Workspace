import { useCallback, useEffect, useRef, useState } from 'react';
import { api, DocItem, formatBytes, formatDate, Grant, json, LinkInfo, precheckFile, Role, uploadFile, Version } from '../api';
import { downloadUrl, errorText, Modal, useToast } from '../ui';

interface Directory {
  users: { id: string; name: string; role: Role }[];
  groups: { id: string; name: string }[];
}

type Tab = 'versions' | 'sharing' | 'links';

export default function DocumentPanel({ docId, onClose, onError: onErrorProp }: { docId: string; onClose: () => void; onError: (e: unknown) => void }) {
  // Stable identity: the parent's handler changes every render, and the tabs' load effects depend on it.
  const onErrorRef = useRef(onErrorProp);
  onErrorRef.current = onErrorProp;
  const onError = useCallback((e: unknown) => onErrorRef.current(e), []);
  const [doc, setDoc] = useState<DocItem | null>(null);
  const [tab, setTab] = useState<Tab>('versions');
  const [error, setError] = useState<string | null>(null);

  const loadDoc = useCallback(async () => {
    try {
      setDoc((await api<{ document: DocItem }>(`/documents/${docId}`)).document);
    } catch (err) {
      setError(errorText(err));
    }
  }, [docId]);

  useEffect(() => {
    void loadDoc();
  }, [loadDoc]);

  return (
    <Modal title={doc?.filename ?? 'Document'} onClose={onClose} wide>
      {error ? (
        <div className="state error">{error}</div>
      ) : !doc ? (
        <div className="state"><div className="spinner" /> Loading…</div>
      ) : (
        <>
          <div className="meta-grid">
            <div><span className="muted">Owner</span>{doc.owner?.name}</div>
            <div><span className="muted">Type</span>{doc.type.toUpperCase()}</div>
            <div><span className="muted">Size</span>{formatBytes(doc.size)}</div>
            <div><span className="muted">Created</span>{formatDate(doc.createdAt)}</div>
            <div><span className="muted">Updated</span>{formatDate(doc.updatedAt)}</div>
            <div><span className="muted">Your access</span>{doc.myAccess}</div>
          </div>
          <div className="tabs" role="tablist">
            <button role="tab" className={tab === 'versions' ? 'active' : ''} onClick={() => setTab('versions')}>
              Versions
            </button>
            {doc.permissions.canShare && (
              <button role="tab" className={tab === 'sharing' ? 'active' : ''} onClick={() => setTab('sharing')}>
                Sharing
              </button>
            )}
            {doc.permissions.canManageLinks && (
              <button role="tab" className={tab === 'links' ? 'active' : ''} onClick={() => setTab('links')}>
                Temporary links
              </button>
            )}
          </div>
          {tab === 'versions' && <VersionsTab doc={doc} onChanged={loadDoc} onError={onError} />}
          {tab === 'sharing' && doc.permissions.canShare && <SharingTab doc={doc} onError={onError} />}
          {tab === 'links' && doc.permissions.canManageLinks && <LinksTab doc={doc} onError={onError} />}
        </>
      )}
    </Modal>
  );
}

function VersionsTab({ doc, onChanged, onError }: { doc: DocItem; onChanged: () => Promise<void>; onError: (e: unknown) => void }) {
  const toast = useToast();
  const [versions, setVersions] = useState<Version[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [upload, setUpload] = useState<number | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    try {
      setVersions((await api<{ items: Version[] }>(`/documents/${doc.id}/versions`)).items);
    } catch (err) {
      setLoadError(errorText(err));
    }
  }, [doc.id]);
  useEffect(() => {
    void load();
  }, [load]);

  const pick = async (file?: File) => {
    if (input.current) input.current.value = '';
    if (!file) return;
    setUploadError(null);
    const problem = precheckFile(file);
    if (problem) return setUploadError(problem);
    if (!file.name.toLowerCase().endsWith(`.${doc.type}`)) return setUploadError(`A new version must be a ${doc.type.toUpperCase()} file.`);
    setUpload(0);
    try {
      await uploadFile(`/documents/${doc.id}/versions`, file, setUpload);
      toast('ok', 'New version uploaded');
      await Promise.all([load(), onChanged()]);
    } catch (err) {
      setUploadError(errorText(err));
    } finally {
      setUpload(null);
    }
  };

  return (
    <div>
      {doc.permissions.canUploadVersion && (
        <div className="row gap wrap mb">
          <input ref={input} type="file" accept={`.${doc.type}`} hidden onChange={(e) => void pick(e.target.files?.[0])} />
          <button className="btn primary sm" disabled={upload !== null} onClick={() => input.current?.click()}>
            ⬆ Upload new version
          </button>
          {upload !== null && (
            <div className="progress inline"><div style={{ width: `${upload}%` }} /></div>
          )}
        </div>
      )}
      {uploadError && <div className="alert error">{uploadError}</div>}
      {loadError ? (
        <div className="state error">{loadError}</div>
      ) : !versions ? (
        <div className="state"><div className="spinner" /> Loading versions…</div>
      ) : (
        <table className="doc-table compact">
          <thead>
            <tr><th>Version</th><th>Uploaded by</th><th>When</th><th>Size</th><th /></tr>
          </thead>
          <tbody>
            {versions.map((v) => (
              <tr key={v.versionNo}>
                <td>v{v.versionNo} {v.current && <span className="badge ok">current</span>}</td>
                <td>{v.uploadedBy.name}</td>
                <td>{formatDate(v.createdAt)}</td>
                <td>{formatBytes(v.size)}</td>
                <td className="right">
                  <button className="btn sm" onClick={() => downloadUrl(`/api/documents/${doc.id}/versions/${v.versionNo}/download`, v.originalName).catch(onError)}>
                    Download
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

function SharingTab({ doc, onError }: { doc: DocItem; onError: (e: unknown) => void }) {
  const toast = useToast();
  const [grants, setGrants] = useState<Grant[] | null>(null);
  const [dir, setDir] = useState<Directory | null>(null);
  const [target, setTarget] = useState('');
  const [level, setLevel] = useState<'view' | 'edit'>('view');
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [g, d] = await Promise.all([api<{ items: Grant[] }>(`/documents/${doc.id}/grants`), api<Directory>('/directory')]);
      setGrants(g.items);
      setDir(d);
    } catch (err) {
      onError(err);
    }
  }, [doc.id, onError]);
  useEffect(() => {
    void load();
  }, [load]);

  const [ttype, tid] = target.split(':') as ['user' | 'group' | '', string];
  const targetUser = ttype === 'user' ? dir?.users.find((u) => u.id === tid) : undefined;
  const editDisabledReason = !doc.permissions.canGrantEdit
    ? 'Editors can only give view access'
    : targetUser?.role === 'viewer'
      ? 'Viewers can never be given edit access'
      : null;

  useEffect(() => {
    if (editDisabledReason && level === 'edit') setLevel('view');
  }, [editDisabledReason, level]);

  const add = async () => {
    if (!ttype) return setFormError('Choose a person or group.');
    setBusy(true);
    setFormError(null);
    try {
      await api(`/documents/${doc.id}/grants`, json('PUT', { principalType: ttype, principalId: tid, level }));
      toast('ok', 'Access updated');
      setTarget('');
      await load();
    } catch (err) {
      setFormError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (g: Grant) => {
    try {
      await api(`/documents/${doc.id}/grants/${g.principalType}/${g.principalId}`, json('DELETE'));
      toast('ok', `Removed access for ${g.name}`);
      await load();
    } catch (err) {
      onError(err);
    }
  };

  return (
    <div>
      <div className="share-form">
        <select value={target} onChange={(e) => setTarget(e.target.value)} aria-label="Share with">
          <option value="">Share with…</option>
          <optgroup label="People">
            {dir?.users
              .filter((u) => u.id !== doc.owner?.id)
              .map((u) => (
                <option key={u.id} value={`user:${u.id}`}>{u.name} ({u.role})</option>
              ))}
          </optgroup>
          <optgroup label="Groups">
            {dir?.groups.map((g) => (
              <option key={g.id} value={`group:${g.id}`}>{g.name}</option>
            ))}
          </optgroup>
        </select>
        <select value={level} onChange={(e) => setLevel(e.target.value as 'view' | 'edit')} aria-label="Access level">
          <option value="view">Can view</option>
          <option value="edit" disabled={!!editDisabledReason}>Can edit{editDisabledReason ? ` — ${editDisabledReason}` : ''}</option>
        </select>
        <button className="btn primary sm" disabled={busy} onClick={() => void add()}>
          {busy ? 'Saving…' : 'Give access'}
        </button>
      </div>
      {formError && <div className="alert error">{formError}</div>}
      {ttype === 'group' && level === 'edit' && (
        <p className="small muted">Group members with the Viewer role will still only be able to view.</p>
      )}
      {!grants ? (
        <div className="state"><div className="spinner" /> Loading…</div>
      ) : grants.length === 0 ? (
        <div className="state empty small">Only the owner{doc.permissions.canGrantEdit ? ' and admins' : ''} can see this document.</div>
      ) : (
        <ul className="list">
          {grants.map((g) => (
            <li key={g.principalId}>
              <span>
                {g.principalType === 'group' ? '👥 ' : '👤 '}
                <b>{g.name}</b> {g.role && <span className="muted small">({g.role})</span>}
              </span>
              <span className="row gap">
                <span className="badge">{g.level === 'edit' ? 'Can edit' : 'Can view'}</span>
                <button className="btn sm danger-outline" onClick={() => void remove(g)}>Remove</button>
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

const DURATIONS = [
  { label: '1 minute (demo)', minutes: 1 },
  { label: '15 minutes', minutes: 15 },
  { label: '1 hour', minutes: 60 },
  { label: '24 hours', minutes: 1440 },
];

function LinksTab({ doc, onError }: { doc: DocItem; onError: (e: unknown) => void }) {
  const toast = useToast();
  const [links, setLinks] = useState<LinkInfo[] | null>(null);
  const [minutes, setMinutes] = useState(15);
  const [created, setCreated] = useState<{ url: string; expiresAt: string } | null>(null);
  const [, tick] = useState(0);

  const load = useCallback(async () => {
    try {
      setLinks((await api<{ items: LinkInfo[] }>(`/documents/${doc.id}/links`)).items);
    } catch (err) {
      onError(err);
    }
  }, [doc.id, onError]);
  useEffect(() => {
    void load();
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [load]);

  const create = async () => {
    try {
      const res = await api<{ link: { path: string; expiresAt: string } }>(`/documents/${doc.id}/links`, json('POST', { minutes }));
      setCreated({ url: `${window.location.origin}${res.link.path}`, expiresAt: res.link.expiresAt });
      await load();
    } catch (err) {
      onError(err);
    }
  };

  const revoke = async (id: string) => {
    try {
      await api(`/documents/${doc.id}/links/${id}`, json('DELETE'));
      toast('ok', 'Link ended');
      await load();
    } catch (err) {
      onError(err);
    }
  };

  const remaining = (iso: string) => {
    const ms = new Date(iso).getTime() - Date.now();
    if (ms <= 0) return 'expired';
    const m = Math.floor(ms / 60000);
    const s = Math.floor((ms % 60000) / 1000);
    return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m left` : `${m}m ${s}s left`;
  };

  return (
    <div>
      <p className="small muted">
        Anyone with the link can view this document (current version) without an account until it expires. They cannot edit,
        share or browse anything else.
      </p>
      <div className="row gap wrap mb">
        <select value={minutes} onChange={(e) => setMinutes(Number(e.target.value))} aria-label="Link duration">
          {DURATIONS.map((d) => (
            <option key={d.minutes} value={d.minutes}>{d.label}</option>
          ))}
        </select>
        <button className="btn primary sm" onClick={() => void create()}>Create link</button>
      </div>
      {created && (
        <div className="alert ok">
          <div className="small">Copy this link now — it will not be shown again.</div>
          <div className="row gap">
            <input readOnly value={created.url} onFocus={(e) => e.target.select()} className="grow" />
            <button
              className="btn sm"
              onClick={() => navigator.clipboard.writeText(created.url).then(() => toast('ok', 'Link copied'), () => toast('error', 'Copy failed — select and copy manually'))}
            >
              Copy
            </button>
          </div>
        </div>
      )}
      <h3>Active links</h3>
      {!links ? (
        <div className="state"><div className="spinner" /></div>
      ) : links.length === 0 ? (
        <div className="state empty small">No active links.</div>
      ) : (
        <ul className="list">
          {links.map((l) => (
            <li key={l.id}>
              <span>
                Created by {l.createdBy.name} · {formatDate(l.createdAt)}
                <br />
                <span className="small muted">Expires {formatDate(l.expiresAt)} · {remaining(l.expiresAt)}</span>
              </span>
              <button className="btn sm danger-outline" onClick={() => void revoke(l.id)}>End now</button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

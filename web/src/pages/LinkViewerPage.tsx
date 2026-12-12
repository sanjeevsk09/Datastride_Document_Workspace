import { useEffect, useRef, useState } from 'react';
import { useParams } from 'react-router-dom';
import { api, ApiError, formatBytes } from '../api';

interface LinkMeta {
  filename: string;
  type: 'pdf' | 'csv' | 'txt';
  size: number;
  expiresAt: string;
  serverTime: string;
}

type State =
  | { kind: 'loading' }
  | { kind: 'ready'; meta: LinkMeta; blobUrl?: string; text?: string }
  | { kind: 'ended'; title: string; message: string };

const ENDED: Record<string, string> = {
  LINK_EXPIRED: 'Link expired',
  LINK_REVOKED: 'Link ended',
  DOC_UNAVAILABLE: 'Document unavailable',
};

/**
 * Account-less, view-only viewer. The content lives only in memory (blob / string) and is dropped
 * the moment the link expires, is revoked, or the document is trashed.
 */
export default function LinkViewerPage() {
  const { token = '' } = useParams();
  const [state, setState] = useState<State>({ kind: 'loading' });
  const [now, setNow] = useState(Date.now());
  const clockSkew = useRef(0);
  const blobRef = useRef<string | null>(null);

  const end = (title: string, message: string) => {
    if (blobRef.current) URL.revokeObjectURL(blobRef.current);
    blobRef.current = null;
    setState({ kind: 'ended', title, message });
  };

  const fail = (err: unknown) => {
    if (err instanceof ApiError && err.code && ENDED[err.code]) end(ENDED[err.code], err.message);
    else if (err instanceof ApiError && err.status === 404) end('Link not found', 'This link is not valid.');
    else end('Could not open link', err instanceof Error ? err.message : 'Unknown error');
  };

  // Initial load: metadata, then content into memory.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const meta = await api<LinkMeta>(`/public/links/${encodeURIComponent(token)}`);
        clockSkew.current = new Date(meta.serverTime).getTime() - Date.now();
        const res = await fetch(`/api/public/links/${encodeURIComponent(token)}/content`, { cache: 'no-store' });
        if (!res.ok) {
          const body = await res.json().catch(() => null);
          throw new ApiError(res.status, body?.error?.message ?? 'Failed to load', body?.error?.code);
        }
        if (cancelled) return;
        if (meta.type === 'pdf') {
          const url = URL.createObjectURL(await res.blob());
          blobRef.current = url;
          setState({ kind: 'ready', meta, blobUrl: url });
        } else {
          setState({ kind: 'ready', meta, text: await res.text() });
        }
      } catch (err) {
        if (!cancelled) fail(err);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  // Local countdown using server time; ends the view exactly at expiry even if the network is down.
  useEffect(() => {
    if (state.kind !== 'ready') return;
    const t = setInterval(() => {
      const serverNow = Date.now() + clockSkew.current;
      setNow(serverNow);
      if (serverNow >= new Date(state.meta.expiresAt).getTime()) {
        end('Link expired', 'This link has expired. Ask the document owner for a new one.');
      }
    }, 1000);
    return () => clearInterval(t);
  }, [state]);

  // Server re-check every 10 s: catches early revocation and trashing by the owner.
  useEffect(() => {
    if (state.kind !== 'ready') return;
    const t = setInterval(() => {
      api(`/public/links/${encodeURIComponent(token)}`).catch((err) => {
        if (err instanceof ApiError && err.status !== 0) fail(err);
      });
    }, 10_000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.kind, token]);

  useEffect(() => () => {
    if (blobRef.current) URL.revokeObjectURL(blobRef.current);
  }, []);

  if (state.kind === 'loading') return <div className="center-screen"><div className="spinner" /> Opening shared document…</div>;
  if (state.kind === 'ended')
    return (
      <div className="center-screen">
        <div className="card ended">
          <div className="ended-icon">⏱</div>
          <h1>{state.title}</h1>
          <p className="muted">{state.message}</p>
        </div>
      </div>
    );

  const msLeft = new Date(state.meta.expiresAt).getTime() - now;
  const mins = Math.max(0, Math.floor(msLeft / 60000));
  const secs = Math.max(0, Math.floor((msLeft % 60000) / 1000));

  return (
    <div className="viewer">
      <header className="viewer-bar">
        <div>
          <b>{state.meta.filename}</b> <span className="muted small">· {formatBytes(state.meta.size)} · view only</span>
        </div>
        <div className={`badge ${msLeft < 60_000 ? 'warn' : ''}`}>
          Access ends in {mins >= 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m` : `${mins}m ${String(secs).padStart(2, '0')}s`}
        </div>
      </header>
      <div className="viewer-body" onContextMenu={(e) => e.preventDefault()}>
        {state.blobUrl ? (
          <iframe title={state.meta.filename} src={`${state.blobUrl}#toolbar=0`} className="pdf-frame" />
        ) : state.meta.type === 'csv' ? (
          <CsvTable text={state.text ?? ''} />
        ) : (
          <pre className="text-view">{state.text}</pre>
        )}
      </div>
    </div>
  );
}

function CsvTable({ text }: { text: string }) {
  const rows = text.split(/\r?\n/).filter((r) => r.length).slice(0, 2000).map(parseCsvLine);
  if (!rows.length) return <div className="state empty">Empty file</div>;
  return (
    <div className="csv-wrap">
      <table className="doc-table compact">
        <thead><tr>{rows[0].map((c, i) => <th key={i}>{c}</th>)}</tr></thead>
        <tbody>{rows.slice(1).map((r, i) => <tr key={i}>{r.map((c, j) => <td key={j}>{c}</td>)}</tr>)}</tbody>
      </table>
    </div>
  );
}

function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') q = false;
      else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur);
  return out;
}

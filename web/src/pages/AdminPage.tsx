import { useCallback, useEffect, useState } from 'react';
import { api, formatDate, json, Role } from '../api';
import { useSession } from '../session';
import { errorText, useToast } from '../ui';

interface AdminUser {
  id: string;
  username: string;
  name: string;
  role: Role;
  groups: { id: string; name: string }[];
}
interface AdminGroup {
  id: string;
  name: string;
  members: { id: string; name: string }[];
}
interface AuditItem {
  _id: string;
  at: string;
  actorName: string | null;
  action: string;
  documentId: string | null;
  details: Record<string, unknown>;
}

export default function AdminPage() {
  const [tab, setTab] = useState<'users' | 'groups' | 'audit'>('users');
  return (
    <div>
      <div className="page-head">
        <div>
          <h1>Admin</h1>
          <p className="muted">Role and group changes apply to signed-in users on their very next action.</p>
        </div>
      </div>
      <div className="tabs">
        <button className={tab === 'users' ? 'active' : ''} onClick={() => setTab('users')}>Users & roles</button>
        <button className={tab === 'groups' ? 'active' : ''} onClick={() => setTab('groups')}>Groups</button>
        <button className={tab === 'audit' ? 'active' : ''} onClick={() => setTab('audit')}>Activity log</button>
      </div>
      {tab === 'users' && <UsersTab />}
      {tab === 'groups' && <GroupsTab />}
      {tab === 'audit' && <AuditTab />}
    </div>
  );
}

function UsersTab() {
  const { me } = useSession();
  const toast = useToast();
  const [users, setUsers] = useState<AdminUser[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      setUsers((await api<{ items: AdminUser[] }>('/admin/users')).items);
    } catch (err) {
      setError(errorText(err));
    }
  }, []);
  useEffect(() => void load(), [load]);

  const change = async (u: AdminUser, role: Role) => {
    try {
      await api(`/admin/users/${u.id}/role`, json('PATCH', { role }));
      toast('ok', `${u.name} is now ${role}`);
      await load();
    } catch (err) {
      toast('error', errorText(err));
    }
  };

  if (error) return <div className="state error">{error}</div>;
  if (!users) return <div className="state"><div className="spinner" /> Loading…</div>;
  return (
    <div className="card table-card">
      <table className="doc-table">
        <thead><tr><th>Name</th><th>Username</th><th>Groups</th><th>Role</th></tr></thead>
        <tbody>
          {users.map((u) => (
            <tr key={u.id}>
              <td>{u.name}</td>
              <td className="muted">{u.username}</td>
              <td>{u.groups.map((g) => g.name).join(', ') || <span className="muted">—</span>}</td>
              <td>
                <select value={u.role} disabled={u.id === me?.id} title={u.id === me?.id ? 'You cannot change your own role' : ''} onChange={(e) => void change(u, e.target.value as Role)} aria-label={`Role for ${u.name}`}>
                  <option value="admin">Admin</option>
                  <option value="editor">Editor</option>
                  <option value="viewer">Viewer</option>
                </select>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function GroupsTab() {
  const toast = useToast();
  const [groups, setGroups] = useState<AdminGroup[] | null>(null);
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [name, setName] = useState('');
  const [nameError, setNameError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [g, u] = await Promise.all([api<{ items: AdminGroup[] }>('/admin/groups'), api<{ items: AdminUser[] }>('/admin/users')]);
      setGroups(g.items);
      setUsers(u.items);
    } catch (err) {
      toast('error', errorText(err));
    }
  }, [toast]);
  useEffect(() => void load(), [load]);

  const run = async (fn: () => Promise<unknown>, ok: string) => {
    try {
      await fn();
      toast('ok', ok);
      await load();
    } catch (err) {
      toast('error', errorText(err));
    }
  };

  const create = async () => {
    if (!name.trim()) return setNameError('Enter a group name.');
    setNameError(null);
    try {
      await api('/admin/groups', json('POST', { name: name.trim() }));
      setName('');
      toast('ok', 'Group created');
      await load();
    } catch (err) {
      setNameError(errorText(err));
    }
  };

  if (!groups) return <div className="state"><div className="spinner" /> Loading…</div>;
  return (
    <div>
      <div className="row gap mb">
        <input placeholder="New group name" value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && void create()} />
        <button className="btn primary sm" onClick={() => void create()}>Create group</button>
      </div>
      {nameError && <div className="alert error">{nameError}</div>}
      {groups.length === 0 && <div className="state empty">No groups yet.</div>}
      <div className="group-grid">
        {groups.map((g) => (
          <div key={g.id} className="card group-card">
            <div className="row between">
              <h3>👥 {g.name}</h3>
              <button className="btn sm danger-outline" onClick={() => void run(() => api(`/admin/groups/${g.id}`, json('DELETE')), `Deleted ${g.name}`)}>
                Delete
              </button>
            </div>
            {g.members.length === 0 ? (
              <div className="muted small">No members</div>
            ) : (
              <ul className="list">
                {g.members.map((m) => (
                  <li key={m.id}>
                    {m.name}
                    <button className="btn sm ghost" onClick={() => void run(() => api(`/admin/groups/${g.id}/members/${m.id}`, json('DELETE')), `Removed ${m.name} from ${g.name}`)}>
                      Remove
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <select
              value=""
              onChange={(e) => e.target.value && void run(() => api(`/admin/groups/${g.id}/members`, json('POST', { userId: e.target.value })), 'Member added')}
              aria-label={`Add member to ${g.name}`}
            >
              <option value="">+ Add member…</option>
              {users.filter((u) => !g.members.some((m) => m.id === u.id)).map((u) => (
                <option key={u.id} value={u.id}>{u.name}</option>
              ))}
            </select>
          </div>
        ))}
      </div>
    </div>
  );
}

function AuditTab() {
  const [items, setItems] = useState<AuditItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api<{ items: AuditItem[] }>('/admin/audit').then((r) => setItems(r.items), (e) => setError(errorText(e)));
  }, []);
  if (error) return <div className="state error">{error}</div>;
  if (!items) return <div className="state"><div className="spinner" /> Loading…</div>;
  if (!items.length) return <div className="state empty">No activity recorded yet.</div>;
  return (
    <div className="card table-card">
      <table className="doc-table compact">
        <thead><tr><th>When</th><th>Who</th><th>Action</th><th>Details</th></tr></thead>
        <tbody>
          {items.map((a) => (
            <tr key={a._id}>
              <td>{formatDate(a.at)}</td>
              <td>{a.actorName ?? <span className="muted">system / link</span>}</td>
              <td><code>{a.action}</code></td>
              <td className="small muted mono">{JSON.stringify(a.details)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

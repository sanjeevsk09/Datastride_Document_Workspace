import { FormEvent, useState } from 'react';
import { Navigate, useLocation, useNavigate } from 'react-router-dom';
import { useSession } from '../session';

const DEMO = [
  ['alice', 'Admin'],
  ['bob', 'Editor'],
  ['charlie', 'Editor'],
  ['david', 'Viewer'],
];

export default function LoginPage() {
  const { me, login } = useSession();
  const nav = useNavigate();
  const loc = useLocation();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (me) return <Navigate to="/" replace />;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!username.trim() || !password) {
      setError('Enter your username and password.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await login(username.trim(), password);
      nav((loc.state as { from?: string } | null)?.from ?? '/', { replace: true });
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="login-wrap">
      <form className="card login-card" onSubmit={submit} noValidate>
        <h1>Sign in</h1>
        <p className="muted">Secure Document Workspace</p>
        <label>
          Username
          <input value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" autoFocus />
        </label>
        <label>
          Password
          <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" />
        </label>
        {error && <div className="alert error" role="alert">{error}</div>}
        <button className="btn primary block" disabled={busy}>
          {busy ? 'Signing in…' : 'Sign in'}
        </button>
        <div className="demo">
          <div className="muted small">Demo accounts (password = username + 123)</div>
          <div className="demo-grid">
            {DEMO.map(([u, r]) => (
              <button
                type="button"
                key={u}
                className="btn ghost sm"
                onClick={() => {
                  setUsername(u);
                  setPassword(`${u}123`);
                }}
              >
                {u} <span className="muted">· {r}</span>
              </button>
            ))}
          </div>
        </div>
      </form>
    </div>
  );
}

import { Navigate, NavLink, Route, Routes, useLocation } from 'react-router-dom';
import { SessionProvider, useSession } from './session';
import LoginPage from './pages/LoginPage';
import WorkspacePage from './pages/WorkspacePage';
import AdminPage from './pages/AdminPage';
import LinkViewerPage from './pages/LinkViewerPage';
import { ReactNode } from 'react';
import { ToastProvider } from './ui';

function Shell({ children }: { children: ReactNode }) {
  const { me, logout } = useSession();
  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <span className="logo">▣</span> Document Workspace
        </div>
        <nav className="nav">
          <NavLink to="/" end>
            Documents
          </NavLink>
          <NavLink to="/trash">Trash</NavLink>
          {me?.role === 'admin' && <NavLink to="/admin">Admin</NavLink>}
        </nav>
        <div className="who">
          <span className="who-name">{me?.name}</span>
          <span className={`badge role-${me?.role}`}>{me?.role}</span>
          <button className="btn ghost sm" onClick={() => void logout()}>
            Sign out
          </button>
        </div>
      </header>
      <main className="content">{children}</main>
    </div>
  );
}

function Protected({ children, admin }: { children: ReactNode; admin?: boolean }) {
  const { me, loading } = useSession();
  const loc = useLocation();
  if (loading) return <div className="center-screen"><div className="spinner" /> Loading…</div>;
  if (!me) return <Navigate to="/login" replace state={{ from: loc.pathname }} />;
  if (admin && me.role !== 'admin') return <Shell><div className="state error">Only admins can open this page.</div></Shell>;
  return <Shell>{children}</Shell>;
}

export default function App() {
  return (
    <SessionProvider>
      <ToastProvider>
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        {/* Public, account-less viewer for temporary links: no app shell, no navigation. */}
        <Route path="/s/:token" element={<LinkViewerPage />} />
        <Route path="/" element={<Protected><WorkspacePage view="active" /></Protected>} />
        <Route path="/trash" element={<Protected><WorkspacePage view="trashed" /></Protected>} />
        <Route path="/admin" element={<Protected admin><AdminPage /></Protected>} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
      </ToastProvider>
    </SessionProvider>
  );
}

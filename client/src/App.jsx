import { useEffect, useLayoutEffect } from 'react';
import { Link, Navigate, Route, Routes, useLocation, useNavigationType, useParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from './api.js';
import { Avatar, Icon, Spinner } from './components/ui.jsx';
import UploadPanel from './components/UploadPanel.jsx';
import { uploader } from './lib/uploader.js';
import Login from './pages/Login.jsx';
import Trips from './pages/Trips.jsx';
import Trip from './pages/Trip.jsx';
import Join from './pages/Join.jsx';
import Settings from './pages/Settings.jsx';
import Privacy from './pages/Privacy.jsx';

export function useMe() {
  return useQuery({ queryKey: ['me'], queryFn: () => api.get('/api/me'), retry: false, staleTime: 60_000 });
}

function Shell({ me, children }) {
  return (
    <div className="app">
      <header className="topbar">
        <Link to="/" className="brand" aria-label="Tripics home">
          tripics
        </Link>
        <nav className="topnav">
          <Link to="/settings" className="iconbtn" aria-label="Settings" title="Settings">
            <Avatar user={me.user} size={30} />
          </Link>
        </nav>
      </header>
      {me.driveNeedsReconnect && (
        <div className="banner banner-danger">
          <Icon name="alert" />
          <span>Your Google Drive is disconnected. Uploads to your trips are paused.</span>
          <Link to="/settings" className="btn btn-sm btn-light">
            Reconnect Drive
          </Link>
        </div>
      )}
      {me.devMode && <div className="devflag" title="Dev mode: email sign-in and local storage. Do not expose publicly.">DEV</div>}
      <main>{children}</main>
      <UploadPanel />
    </div>
  );
}

/** A fresh Trip per album, so each one gets its own opening. */
function TripRoute() {
  return <Trip key={useParams().tripId} />;
}

export default function App() {
  const location = useLocation();
  const qc = useQueryClient();
  const meQ = useMe();
  const navType = useNavigationType();

  // A new page starts at the top; going back returns to where you were.
  useLayoutEffect(() => {
    if (navType !== 'POP') window.scrollTo(0, 0);
  }, [location.pathname]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!meQ.data) return;
    uploader.onItemDone((item) => {
      qc.invalidateQueries({ queryKey: ['media', item.tripId] });
      qc.invalidateQueries({ queryKey: ['days', item.tripId] });
      qc.invalidateQueries({ queryKey: ['trip', item.tripId] });
      qc.invalidateQueries({ queryKey: ['trips'] });
      setTimeout(() => qc.invalidateQueries({ queryKey: ['media', item.tripId] }), 2500); // thumbnails land shortly after
      setTimeout(() => qc.invalidateQueries({ queryKey: ['people', item.tripId] }), 15000); // faces are indexed in the background
    });
    uploader.restore();
  }, [Boolean(meQ.data)]); // eslint-disable-line react-hooks/exhaustive-deps

  const publicRoutes = ['/login', '/privacy'];
  if (publicRoutes.includes(location.pathname)) {
    return (
      <Routes>
        <Route path="/login" element={<Login />} />
        <Route path="/privacy" element={<Privacy />} />
      </Routes>
    );
  }
  if (meQ.isLoading) return <div className="center-screen"><Spinner /></div>;
  if (meQ.error?.status === 401) {
    if (location.pathname.startsWith('/join/')) return <Join signedOut />;
    return <Navigate to={`/login?returnTo=${encodeURIComponent(location.pathname + location.search)}`} replace />;
  }
  if (meQ.error) {
    return (
      <div className="center-screen">
        <p>Could not reach Tripics. {meQ.error.message}</p>
        <button className="btn" onClick={() => meQ.refetch()}>Try again</button>
      </div>
    );
  }

  return (
    <Shell me={meQ.data}>
      <Routes>
        <Route path="/" element={<Trips />} />
        <Route path="/t/:tripId/*" element={<TripRoute />} />
        <Route path="/join/:token" element={<Join />} />
        <Route path="/settings" element={<Settings />} />
        <Route path="*" element={<div className="page"><h1>Not found</h1><Link to="/">Back to trips</Link></div>} />
      </Routes>
    </Shell>
  );
}

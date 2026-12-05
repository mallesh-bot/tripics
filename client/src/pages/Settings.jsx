import { useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api.js';
import { useMe } from '../App.jsx';
import { bytes, dateTime, plural } from '../lib/format.js';
import { Avatar, Icon, Spinner, useToast } from '../components/ui.jsx';

function uptime(s) {
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
}

function OwnerPanel() {
  const qc = useQueryClient();
  const toast = useToast();
  const s = useQuery({ queryKey: ['admin'], queryFn: () => api.get('/api/admin/status'), refetchInterval: 30_000 });
  const setting = useMutation({
    mutationFn: (tripCreation) => api.patch('/api/admin/settings', { tripCreation }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['admin'] });
      qc.invalidateQueries({ queryKey: ['me'] });
    },
  });
  const backup = useMutation({
    mutationFn: () => api.post('/api/admin/backup'),
    onSuccess: (r) => {
      toast(r.ok ? `Backup saved: ${r.name}` : `Backup failed: ${r.error}`, r.ok ? 'info' : 'error');
      qc.invalidateQueries({ queryKey: ['admin'] });
    },
  });
  if (s.isLoading) return <Spinner />;
  if (s.error) return <p className="error-text">{s.error.message}</p>;
  const d = s.data;
  const st = d.storage;
  const usedPct = st.usage?.limit ? (st.usage.used / st.usage.limit) * 100 : null;

  async function disconnect() {
    if (!confirm('Disconnect Google Drive? Uploads and original downloads stop until you reconnect.')) return;
    await api.post('/api/admin/drive/disconnect');
    qc.invalidateQueries();
  }
  async function revokeAll() {
    if (!confirm('Sign everyone out, including you?')) return;
    await api.post('/api/auth/revoke-all');
    window.location.href = '/login';
  }

  return (
    <>
      <section className="card">
        <h2>
          <Icon name="cloud" /> Storage
        </h2>
        {st.kind === 'local' ? (
          <p>
            <span className="pill pill-warn">Dev mode</span> Files are stored on this server's disk instead of Google Drive. Set
            <code> GOOGLE_CLIENT_ID</code> and <code>GOOGLE_CLIENT_SECRET</code> in <code>.env</code> to use Drive.
          </p>
        ) : st.connected ? (
          <p>
            <span className="pill pill-ok">Drive connected</span> {st.usage?.account && <span className="muted">{st.usage.account}</span>}
            {st.connectedAt && <span className="muted small"> · since {dateTime(st.connectedAt.replace(' ', 'T') + 'Z')}</span>}
          </p>
        ) : (
          <p>
            <span className="pill pill-bad">{st.needsReconnect ? 'Drive disconnected' : 'Drive not connected'}</span>{' '}
            {st.needsReconnect ? 'Google revoked access. Uploads are paused; thumbnails still work.' : 'Connect your Google Drive to store trips.'}
          </p>
        )}
        {st.usage && (
          <div className="usage">
            <div className={`usage-bar ${usedPct > 90 ? 'warn' : ''}`}>
              <div style={{ width: `${Math.min(100, usedPct || 0)}%` }} />
            </div>
            <span className="small">
              {bytes(st.usage.used)} used{st.usage.limit ? ` of ${bytes(st.usage.limit)} (${usedPct.toFixed(1)}%)` : ''}
              {usedPct > 90 && <strong className="error-text"> · Storage almost full</strong>}
            </span>
          </div>
        )}
        {st.usageError && <p className="error-text small">{st.usageError}</p>}
        {st.kind === 'drive' && (
          <div className="row-inline">
            <a className="btn btn-primary" href="/auth/drive">
              {st.connected ? 'Reconnect Drive' : 'Connect Google Drive'}
            </a>
            {st.connected && (
              <button className="btn btn-ghost" onClick={disconnect}>
                Disconnect
              </button>
            )}
          </div>
        )}
        {d.trips.length > 0 && (
          <table className="table">
            <thead>
              <tr>
                <th>Trip</th>
                <th className="num">Items</th>
                <th className="num">Size</th>
              </tr>
            </thead>
            <tbody>
              {d.trips.map((t) => (
                <tr key={t.id}>
                  <td>
                    {t.name} {t.archived ? <span className="muted small">(archived)</span> : null}
                  </td>
                  <td className="num">{t.items.toLocaleString()}</td>
                  <td className="num">{bytes(t.bytes)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section className="card">
        <h2>
          <Icon name="settings" /> Who can create trips
        </h2>
        <label className="check">
          <input type="radio" name="tc" checked={d.settings.tripCreation === 'owner'} onChange={() => setting.mutate('owner')} />
          <span>Only me (owner)</span>
        </label>
        <label className="check">
          <input type="radio" name="tc" checked={d.settings.tripCreation === 'anyone'} onChange={() => setting.mutate('anyone')} />
          <span>Anyone who has signed in</span>
        </label>
      </section>

      <section className="card">
        <h2>
          <Icon name="archive" /> Backups
        </h2>
        <p className="muted small">The database is backed up nightly at 03:00 IST to Tripics/_backups in Drive. The latest 14 are kept.</p>
        <button className="btn" onClick={() => backup.mutate()} disabled={backup.isPending}>
          {backup.isPending ? 'Backing up…' : 'Back up now'}
        </button>
        {d.backups.length > 0 ? (
          <ul className="plain-list">
            {d.backups.slice(0, 5).map((b, i) => (
              <li key={i}>
                <span className={`pill ${b.ok ? 'pill-ok' : 'pill-bad'}`}>{b.ok ? 'OK' : 'Failed'}</span> {b.name} · {dateTime(b.createdAt.replace(' ', 'T') + 'Z')}
                {b.ok ? ` · ${bytes(b.size)}` : <span className="error-text"> · {b.error}</span>}
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted small">No backups yet.</p>
        )}
      </section>

      <section className="card">
        <h2>
          <Icon name="info" /> Health
        </h2>
        <div className="stats">
          <div>
            <span>Uptime</span>
            <strong>{uptime(d.health.uptimeS)}</strong>
          </div>
          <div>
            <span>Disk free</span>
            <strong>{d.health.disk ? `${bytes(d.health.disk.free)} of ${bytes(d.health.disk.total)}` : '—'}</strong>
          </div>
          <div>
            <span>Processing queue</span>
            <strong>{d.health.queue}</strong>
          </div>
          <div>
            <span>Uploads in progress</span>
            <strong>{d.health.uploadsInProgress}</strong>
          </div>
          <div>
            <span>Failed items</span>
            <strong>{d.health.failed}</strong>
          </div>
          <div>
            <span>Video posters</span>
            <strong>{d.health.ffmpeg ? 'ffmpeg ready' : 'ffmpeg missing'}</strong>
          </div>
          <div>
            <span>Users</span>
            <strong>{d.users}</strong>
          </div>
          <div>
            <span>Last backup</span>
            <strong>{d.backups.find((b) => b.ok) ? dateTime(d.backups.find((b) => b.ok).createdAt.replace(' ', 'T') + 'Z') : 'never'}</strong>
          </div>
        </div>
        {d.health.disk && d.health.disk.free / d.health.disk.total < 0.2 && <p className="error-text">Server disk is over 80% full.</p>}
      </section>

      <section className="card">
        <h2>Security</h2>
        <button className="btn btn-danger" onClick={revokeAll}>
          Sign out everyone
        </button>
      </section>
    </>
  );
}

export default function Settings() {
  const me = useMe().data;
  const qc = useQueryClient();
  const [params] = useSearchParams();
  async function logout() {
    await api.post('/api/auth/logout');
    qc.clear();
    window.location.href = '/login';
  }
  return (
    <div className="page narrow">
      <h1>Settings</h1>
      {params.get('error') && <p className="notice notice-bad">{params.get('error')}</p>}
      {params.get('connected') && <p className="notice notice-ok">Google Drive connected.</p>}
      <section className="card account">
        <Avatar user={me.user} size={48} />
        <div>
          <strong>{me.user.name}</strong>
          <div className="muted small">
            {me.user.email}
            {me.user.isOwner && ' · Owner'}
          </div>
        </div>
        <button className="btn btn-ghost" onClick={logout}>
          <Icon name="logout" size={18} /> Sign out
        </button>
      </section>
      {me.user.isOwner ? <OwnerPanel /> : <p className="muted">Face grouping and trip settings are in each trip's Members tab.</p>}
      <p className="muted small center">
        Tripics · max file size {bytes(me.maxFileBytes)} · {plural(3, 'parallel upload')}
      </p>
    </div>
  );
}

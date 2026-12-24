import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api.js';
import { useMe } from '../App.jsx';
import { bytes, dateTime, plural } from '../lib/format.js';
import { Avatar, Field, Icon, Modal, Spinner, useToast } from '../components/ui.jsx';

function uptime(s) {
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
}

function DriveCard() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['drive'], queryFn: () => api.get('/api/drive') });
  if (q.isLoading) return <Spinner />;
  if (q.error) return <p className="error-text">{q.error.message}</p>;
  const st = q.data;
  const usedPct = st.usage?.limit ? (st.usage.used / st.usage.limit) * 100 : null;

  async function disconnect() {
    if (!confirm('Disconnect Google Drive? Uploads and original downloads in your trips stop until you reconnect. Nothing is deleted.')) return;
    await api.post('/api/drive/disconnect');
    qc.invalidateQueries();
  }

  return (
    <section className="card">
      <h2>
        <Icon name="cloud" /> Your Google Drive
      </h2>
      {st.kind === 'local' && st.connected ? (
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
          {st.needsReconnect ? 'Google ended the connection. Uploads to your trips are paused.' : 'Connect it to create your own trips. Joining friends\' trips never needs it.'}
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
      {(st.kind === 'drive' || !st.connected) && (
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
      {st.trips.length > 0 && (
        <table className="table">
          <thead>
            <tr>
              <th>Trip</th>
              <th className="num">Items</th>
              <th className="num">Size</th>
            </tr>
          </thead>
          <tbody>
            {st.trips.map((t) => (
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
  );
}

/** Site owner only: who uses the server most, with a block button. */
function UsersCard() {
  const qc = useQueryClient();
  const toast = useToast();
  const q = useQuery({ queryKey: ['admin-users'], queryFn: () => api.get('/api/admin/users') });
  if (!q.data) return null;
  async function block(u) {
    if (!u.blocked && !confirm(`Block ${u.name}? They are signed out now and can't sign in again. Their trips and photos stay.`)) return;
    try {
      await api.patch(`/api/admin/users/${u.id}`, { blocked: !u.blocked });
      qc.invalidateQueries({ queryKey: ['admin-users'] });
    } catch (e) {
      toast(e.message, 'error');
    }
  }
  return (
    <section className="card">
      <h2>
        <Icon name="members" /> People
      </h2>
      <p className="muted small">Data used in the last 7 days, most first. You can't see what is in other people's trips.</p>
      <ul className="member-list">
        {q.data.users.map((u) => (
          <li key={u.id}>
            <div className="member-main">
              <strong>
                {u.name} {u.blocked && <span className="pill pill-bad">Blocked</span>}
              </strong>
              <span className="muted small">{u.email}</span>
              <span className="muted small">
                {plural(u.trips, 'trip')} · {bytes(u.up)} up · {bytes(u.down)} down
              </span>
            </div>
            {!u.isOwner && (
              <button className="btn btn-sm" onClick={() => block(u)}>
                {u.blocked ? 'Unblock' : 'Block'}
              </button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

function DeleteAccount({ email }) {
  const [open, setOpen] = useState(false);
  const [confirmEmail, setConfirmEmail] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function del() {
    setBusy(true);
    try {
      await api.del('/api/me', { confirm: confirmEmail });
      window.location.href = '/login';
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  }
  return (
    <section className="card">
      <h2>Delete account</h2>
      <p className="muted small">Removes you, your trips and your face data from Tripics. Originals in your own Google Drive stay there.</p>
      <button className="btn btn-danger" onClick={() => setOpen(true)}>
        Delete my account
      </button>
      {open && (
        <Modal title="Delete your account" onClose={() => setOpen(false)}>
          <div className="stack">
            <p>Every trip you own disappears for everyone in it. Photos you added to friends' trips stay there without your name, so delete those first if you want them gone. This can't be undone.</p>
            <Field label={`Type "${email}" to confirm`}>
              <input className="input" value={confirmEmail} onChange={(e) => setConfirmEmail(e.target.value)} autoComplete="off" />
            </Field>
            {error && <p className="error-text">{error}</p>}
            <button className="btn btn-danger" disabled={busy || confirmEmail.trim().toLowerCase() !== email} onClick={del}>
              {busy ? 'Deleting…' : 'Delete forever'}
            </button>
          </div>
        </Modal>
      )}
    </section>
  );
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
  async function revokeAll() {
    if (!confirm('Sign everyone out, including you?')) return;
    await api.post('/api/auth/revoke-all');
    window.location.href = '/login';
  }

  return (
    <>
      <section className="card">
        <h2>
          <Icon name="settings" /> Who can create trips
        </h2>
        <label className="check">
          <input type="radio" name="tc" checked={d.settings.tripCreation === 'owner'} onChange={() => setting.mutate('owner')} />
          <span>Only me</span>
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
        <p className="muted small">The database is backed up nightly at 03:00 IST to Tripics/_backups in your Drive. The latest 14 are kept.</p>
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
            <span>Trips</span>
            <strong>{d.trips}</strong>
          </div>
          <div>
            <span>Last backup</span>
            <strong>{d.backups.find((b) => b.ok) ? dateTime(d.backups.find((b) => b.ok).createdAt.replace(' ', 'T') + 'Z') : 'never'}</strong>
          </div>
        </div>
        {d.health.disk && d.health.disk.free / d.health.disk.total < 0.2 && <p className="error-text">Server disk is over 80% full.</p>}
      </section>

      <UsersCard />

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
            {me.user.isOwner && ' · Site owner'}
          </div>
        </div>
        <button className="btn btn-ghost" onClick={logout}>
          <Icon name="logout" size={18} /> Sign out
        </button>
      </section>
      {(me.canCreateTrips || me.driveConnected || me.driveNeedsReconnect) && <DriveCard />}
      {me.user.isOwner ? <OwnerPanel /> : <DeleteAccount email={me.user.email} />}
      <p className="muted small center">
        Tripics · max file size {bytes(me.maxFileBytes)} · {plural(5, 'parallel upload')}
      </p>
    </div>
  );
}

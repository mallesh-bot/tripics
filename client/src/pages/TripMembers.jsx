import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api.js';
import { Avatar, Field, Icon, Spinner, useToast } from '../components/ui.jsx';
import { plural } from '../lib/format.js';

const LINK_KEY = (tripId) => `tripics:invite:${tripId}`;
const loadLink = (tripId) => {
  try {
    return JSON.parse(localStorage.getItem(LINK_KEY(tripId)) || 'null');
  } catch {
    return null;
  }
};
const saveLink = (tripId, v) => {
  try {
    localStorage.setItem(LINK_KEY(tripId), JSON.stringify(v));
  } catch {}
};

function InvitePanel({ trip }) {
  const toast = useToast();
  const qc = useQueryClient();
  const [role, setRole] = useState('editor');
  const [days, setDays] = useState('14');
  const [maxUses, setMaxUses] = useState('');
  const [email, setEmail] = useState('');
  const [link, setLink] = useState(() => loadLink(trip.id));
  const invites = useQuery({ queryKey: ['invites', trip.id], queryFn: () => api.get(`/api/trips/${trip.id}/invites`) });

  // Links are only shown once by the server (it stores a hash); remember the latest locally.
  const linkStillValid = link && invites.data?.invites.some((i) => i.id === link.id);

  async function create(reset) {
    try {
      const body = { role, expiresInDays: Number(days) || 0, maxUses: Number(maxUses) || 0 };
      const r = await api.post(`/api/trips/${trip.id}/invites${reset ? '/reset' : ''}`, body);
      const v = { id: r.invite.id, url: r.url, role: r.invite.role };
      setLink(v);
      saveLink(trip.id, v);
      qc.invalidateQueries({ queryKey: ['invites', trip.id] });
      toast(reset ? 'Old links stopped working. New link ready.' : 'Invite link ready');
    } catch (e) {
      toast(e.message, 'error');
    }
  }
  async function inviteEmail(e) {
    e.preventDefault();
    try {
      const r = await api.post(`/api/trips/${trip.id}/invites`, { role, email, expiresInDays: Number(days) || 0 });
      await navigator.clipboard?.writeText(r.url).catch(() => {});
      toast(`Invited ${email}. They'll see the trip when they sign in with that address.`);
      setEmail('');
      qc.invalidateQueries({ queryKey: ['invites', trip.id] });
    } catch (e2) {
      toast(e2.message, 'error');
    }
  }
  async function revoke(id) {
    await api.del(`/api/trips/${trip.id}/invites/${id}`);
    qc.invalidateQueries({ queryKey: ['invites', trip.id] });
  }
  const msg = (url) => `Join our trip "${trip.name}" on Tripics and add your photos: ${url}`;

  return (
    <section className="card">
      <h2>
        Invite friends
      </h2>
      <p className="muted">Send them a link. They sign in with Google and can add their own photos.</p>
      <div className="row-inline wrap">
        <button className="btn btn-primary" onClick={() => create(false)} disabled={trip.archived}>
          Create invite link
        </button>
        {invites.data?.invites.some((i) => !i.email) && (
          <button className="btn btn-ghost" onClick={() => create(true)} disabled={trip.archived}>
            Replace old link
          </button>
        )}
      </div>

      {linkStillValid && (
        <div className="linkbox">
          <input className="input mono" readOnly value={link.url} onFocus={(e) => e.target.select()} aria-label="Invite link" />
          <div className="row-inline wrap">
            <button
              className="btn btn-sm"
              onClick={async () => {
                await navigator.clipboard.writeText(link.url);
                toast('Link copied');
              }}
            >
              <Icon name="copy" size={16} /> Copy
            </button>
            <a className="btn btn-sm btn-whatsapp" href={`https://wa.me/?text=${encodeURIComponent(msg(link.url))}`} target="_blank" rel="noopener noreferrer">
              WhatsApp
            </a>
            {navigator.share && (
              <button className="btn btn-sm" onClick={() => navigator.share({ title: trip.name, text: msg(link.url) }).catch(() => {})}>
                <Icon name="share" size={16} /> Share
              </button>
            )}
          </div>
          <span className="muted small">Grants {link.role}.</span>
        </div>
      )}

      <details className="invites-list">
        <summary>Link options</summary>
        <div className="row3">
          <Field label="Role">
            <select className="select" value={role} onChange={(e) => setRole(e.target.value)}>
              <option value="editor">Editor (can upload)</option>
              <option value="viewer">Viewer (look &amp; download)</option>
            </select>
          </Field>
          <Field label="Expires">
            <select className="select" value={days} onChange={(e) => setDays(e.target.value)}>
              <option value="1">In 1 day</option>
              <option value="7">In 7 days</option>
              <option value="14">In 14 days</option>
              <option value="30">In 30 days</option>
              <option value="0">Never</option>
            </select>
          </Field>
          <Field label="Max uses">
            <input className="input" type="number" min="1" placeholder="Unlimited" value={maxUses} onChange={(e) => setMaxUses(e.target.value)} />
          </Field>
        </div>
      </details>

      <form className="row-inline wrap invite-email" onSubmit={inviteEmail}>
        <input className="input" type="email" placeholder="friend@gmail.com" value={email} onChange={(e) => setEmail(e.target.value)} required aria-label="Invite by email" />
        <button className="btn" disabled={trip.archived}>
          Invite by email
        </button>
        <span className="muted small">No email is sent. Tell them to sign in at {location.host} with this address.</span>
      </form>

      {invites.data?.invites.length > 0 && (
        <details className="invites-list">
          <summary>{plural(invites.data.invites.length, 'active invite')}</summary>
          <ul className="plain-list">
            {invites.data.invites.map((i) => (
              <li key={i.id}>
                <span className={`role role-${i.role}`}>{i.role}</span> {i.email || 'Link'} · used {i.uses}
                {i.maxUses ? `/${i.maxUses}` : ''}
                {i.expiresAt && ` · expires ${new Date(i.expiresAt).toLocaleDateString()}`}
                <button className="btn btn-xs btn-ghost" onClick={() => revoke(i.id)}>
                  Revoke
                </button>
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

function MySettings({ trip, me }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  async function toggle() {
    const optOut = !me.faceOptOut;
    if (optOut && !confirm(me.claimedPersonId ? 'Turn off face grouping for you? Your person and their face data in this trip are deleted.' : 'Turn off face grouping for you? Tip: claim yourself in People first so we know which faces to delete.')) return;
    setBusy(true);
    try {
      const r = await api.patch(`/api/trips/${trip.id}/me`, { faceOptOut: optOut });
      toast(optOut ? `Face grouping off${r.facesRemoved ? `. Deleted ${plural(r.facesRemoved, 'face')}.` : '.'}` : 'Face grouping on');
      qc.invalidateQueries({ queryKey: ['trip', trip.id] });
      qc.invalidateQueries({ queryKey: ['people', trip.id] });
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="card">
      <h2>
        My settings
      </h2>
      <label className="check">
        <input type="checkbox" checked={!me.faceOptOut} onChange={toggle} disabled={busy} />
        <span>
          Include me in face grouping
          <span className="muted small block">Faces are compared only within this trip. Turning this off deletes your face data here.</span>
        </span>
      </label>
    </section>
  );
}

/** Owner only: face data is made only in trips where they switch it on. */
export function FaceSwitch({ trip }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  async function toggle() {
    if (trip.facesOn && !confirm('Turn off face grouping for this trip? Everyone\'s face data, names and "This is me" here are deleted. Photos stay.')) return;
    setBusy(true);
    try {
      await api.patch(`/api/trips/${trip.id}`, { facesOn: !trip.facesOn });
      toast(trip.facesOn ? 'Face grouping is off. Face data deleted.' : 'Face grouping is on. People appear as photos are scanned.');
      await Promise.all(['trip', 'people'].map((k) => qc.invalidateQueries({ queryKey: [k, trip.id] })));
    } catch (e) {
      toast(e.message, 'error');
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="card">
      <h2>Face grouping</h2>
      <label className="check">
        <input type="checkbox" checked={trip.facesOn} onChange={toggle} disabled={busy || trip.archived} />
        <span>
          Group this trip's photos by person
          <span className="muted small block">Let your friends know before you turn it on. Anyone can leave themselves out, and faces are never compared with other trips.</span>
        </span>
      </label>
    </section>
  );
}

export default function MembersTab({ trip, role, me, userId }) {
  const qc = useQueryClient();
  const toast = useToast();
  const q = useQuery({ queryKey: ['members', trip.id], queryFn: () => api.get(`/api/trips/${trip.id}/members`) });
  const isAdmin = role === 'admin';
  const run = async (fn) => {
    try {
      await fn();
      qc.invalidateQueries({ queryKey: ['members', trip.id] });
      qc.invalidateQueries({ queryKey: ['trip', trip.id] });
    } catch (e) {
      toast(e.message, 'error');
    }
  };

  return (
    <div className="members">
      {isAdmin && <InvitePanel trip={trip} />}
      <section className="card">
        <h2>
          Who's in
        </h2>
        {q.isLoading ? (
          <Spinner />
        ) : (
          <ul className="member-list">
            {q.data.members.map((m) => (
              <li key={m.id} className={m.status === 'pending' ? 'pending' : ''}>
                <Avatar user={m} size={48} />
                <div className="member-main">
                  <strong>
                    {m.name}
                    {m.id === userId && ' (you)'}
                  </strong>
                  <span className="muted small">
                    {[m.email, plural(m.uploads, 'upload'), m.status === 'pending' && 'Waiting for approval'].filter(Boolean).join(' · ')}
                  </span>
                </div>
                {m.isOwner ? (
                  <span className="role role-admin">owner</span>
                ) : isAdmin && m.status === 'pending' ? (
                  <div className="row-inline">
                    <button className="btn btn-sm btn-primary" onClick={() => run(() => api.patch(`/api/trips/${trip.id}/members/${m.id}`, { approve: true }))}>
                      Approve
                    </button>
                    <button className="btn btn-sm btn-ghost" onClick={() => run(() => api.del(`/api/trips/${trip.id}/members/${m.id}`))}>
                      Decline
                    </button>
                  </div>
                ) : isAdmin ? (
                  <div className="row-inline">
                    <select className="select select-sm" value={m.role} onChange={(e) => run(() => api.patch(`/api/trips/${trip.id}/members/${m.id}`, { role: e.target.value }))} aria-label={`Role for ${m.name}`}>
                      <option value="admin">Admin</option>
                      <option value="editor">Editor</option>
                      <option value="viewer">Viewer</option>
                    </select>
                    {m.id !== userId && (
                      <button
                        className="iconbtn"
                        aria-label={`Remove ${m.name}`}
                        title="Remove from trip"
                        onClick={() => confirm(`Remove ${m.name} from ${trip.name}? Their uploads stay.`) && run(() => api.del(`/api/trips/${trip.id}/members/${m.id}`))}
                      >
                        <Icon name="x" size={18} />
                      </button>
                    )}
                  </div>
                ) : (
                  <span className={`role role-${m.role}`}>{m.role}</span>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
      {trip.isOwner && <FaceSwitch trip={trip} />}
      {me.isMember && trip.facesOn && <MySettings trip={trip} me={me} />}
    </div>
  );
}

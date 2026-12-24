import { useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, thumbUrl } from '../api.js';
import { useMe } from '../App.jsx';
import { dateRange, plural } from '../lib/format.js';
import { Empty, Field, Icon, Modal, Spinner } from '../components/ui.jsx';

export function TripForm({ initial = {}, onSubmit, submitLabel, busy, error }) {
  const [name, setName] = useState(initial.name || '');
  const [startDate, setStart] = useState(initial.startDate || '');
  const [endDate, setEnd] = useState(initial.endDate || '');
  const [description, setDesc] = useState(initial.description || '');
  const [approveJoins, setApprove] = useState(Boolean(initial.approveJoins));
  return (
    <form
      id="tripform"
      className="stack"
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit({ name, startDate: startDate || null, endDate: endDate || null, description, ...(initial.id ? { approveJoins } : {}) });
      }}
    >
      <Field label="Trip name">
        <input className="input" value={name} maxLength={80} required onChange={(e) => setName(e.target.value)} placeholder="Goa, Nov 2026" />
      </Field>
      <div className="row2">
        <Field label="Start date">
          <input className="input" type="date" value={startDate} onChange={(e) => setStart(e.target.value)} />
        </Field>
        <Field label="End date">
          <input className="input" type="date" value={endDate} min={startDate || undefined} onChange={(e) => setEnd(e.target.value)} />
        </Field>
      </div>
      <Field label="Description" hint="Optional">
        <textarea className="input" rows={3} value={description} onChange={(e) => setDesc(e.target.value)} />
      </Field>
      {initial.id && (
        <label className="check">
          <input type="checkbox" checked={approveJoins} onChange={(e) => setApprove(e.target.checked)} />
          <span>Approve new members before they can see the trip</span>
        </label>
      )}
      {error && <p className="error-text">{error}</p>}
      <button className="btn btn-primary" type="submit" disabled={busy || !name.trim()}>
        {busy ? 'Saving…' : submitLabel}
      </button>
    </form>
  );
}

/** The one step before a first trip: joining friends' trips never needs it. */
function ConnectDrive() {
  return (
    <div className="stack">
      <p>Your trips are kept in your own Google Drive, in full original quality. Connect it once, then invite your friends.</p>
      <ul className="ticks">
        <li>Tripics can only see the files it puts there, nothing else in your Drive.</li>
        <li>Photos your friends add also use your Drive space.</li>
        <li>You can disconnect at any time. Your files stay in your Drive.</li>
      </ul>
      <a className="btn btn-primary" href={`/auth/drive?returnTo=${encodeURIComponent('/?new=1')}`}>
        <Icon name="cloud" size={18} /> Connect Google Drive
      </a>
    </div>
  );
}

export default function Trips() {
  const me = useMe().data;
  const qc = useQueryClient();
  const nav = useNavigate();
  const [params, setParams] = useSearchParams();
  const [creating, setCreating] = useState(params.get('new') === '1');
  const tripsQ = useQuery({ queryKey: ['trips'], queryFn: () => api.get('/api/trips') });
  const create = useMutation({
    mutationFn: (body) => api.post('/api/trips', body),
    onSuccess: (r) => {
      qc.invalidateQueries({ queryKey: ['trips'] });
      nav(`/t/${r.trip.id}`, { replace: true }); // in place of the open form
    },
  });

  const trips = tripsQ.data?.trips || [];
  return (
    <div className="page">
      <div className="page-head">
        <h1>Your trips</h1>
        {me.canCreateTrips && (
          <button className="btn btn-primary" onClick={() => setCreating(true)}>
            <Icon name="plus" size={18} /> New trip
          </button>
        )}
      </div>

      {tripsQ.data?.pending?.length > 0 && (
        <div className="notice">
          Waiting for an admin to approve you: {tripsQ.data.pending.map((t) => t.name).join(', ')}
        </div>
      )}

      {tripsQ.isLoading ? (
        <Spinner />
      ) : !trips.length ? (
        <Empty icon="photos" title="No trips yet">
          {me.canCreateTrips ? (
            <>
              <p>Create a trip and invite friends with a link. If a friend invited you, open their link, or sign in with the email address they invited.</p>
              <button className="btn btn-primary" onClick={() => setCreating(true)}>
                <Icon name="plus" size={18} /> New trip
              </button>
            </>
          ) : (
            <p>Ask the trip admin for an invite link.</p>
          )}
        </Empty>
      ) : (
        <div className="trip-grid">
          {trips.map((t) => (
            <Link key={t.id} to={`/t/${t.id}`} className="trip-card">
              <div className="trip-cover">
                {t.coverMediaId ? <img src={thumbUrl(t.coverMediaId, 1600)} alt="" /> : <img src="/landing/meadow-soft.jpg" alt="" />}
                {t.archived && <span className="badge badge-dark">Archived</span>}
              </div>
              <div className="trip-info">
                <h2>{t.name}</h2>
                <p>{[dateRange(t.startDate, t.endDate), t.itemCount ? plural(t.itemCount, 'item') : 'No photos yet', t.memberCount > 1 && plural(t.memberCount, 'friend'), !t.isOwner && `by ${t.ownerName.split(' ')[0]}`].filter(Boolean).join(', ')}</p>
              </div>
            </Link>
          ))}
        </div>
      )}

      {creating && (
        <Modal
          title={me.driveConnected ? 'New trip' : 'Connect your Google Drive'}
          onClose={() => {
            setCreating(false);
            if (params.has('new')) setParams({}, { replace: true });
          }}
        >
          {me.driveConnected ? (
            <TripForm onSubmit={(b) => create.mutate(b)} submitLabel="Create trip" busy={create.isPending} error={create.error?.message} />
          ) : (
            <ConnectDrive />
          )}
        </Modal>
      )}
    </div>
  );
}

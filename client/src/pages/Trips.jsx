import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, thumbUrl } from '../api.js';
import { useMe } from '../App.jsx';
import { bytes, dateRange, plural } from '../lib/format.js';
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

export default function Trips() {
  const me = useMe().data;
  const qc = useQueryClient();
  const nav = useNavigate();
  const [creating, setCreating] = useState(false);
  const tripsQ = useQuery({ queryKey: ['trips'], queryFn: () => api.get('/api/trips') });
  const create = useMutation({
    mutationFn: (body) => api.post('/api/trips', body),
    onSuccess: (r) => {
      qc.invalidateQueries({ queryKey: ['trips'] });
      nav(`/t/${r.trip.id}`);
    },
  });

  const trips = tripsQ.data?.trips || [];
  return (
    <div className="page">
      <div className="page-head">
        <h1>Trips</h1>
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
              <p>Create a trip, then invite friends with a link.</p>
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
                {t.coverMediaId ? <img src={thumbUrl(t.coverMediaId, 1600)} alt="" loading="lazy" /> : <Icon name="photos" size={40} />}
                {t.archived && <span className="badge badge-dark">Archived</span>}
              </div>
              <div className="trip-info">
                <div className="trip-title">
                  <h2>{t.name}</h2>
                  <span className={`role role-${t.role}`}>{t.role}</span>
                </div>
                <p className="muted small">
                  {[dateRange(t.startDate, t.endDate), plural(t.itemCount, 'item'), bytes(t.totalBytes), plural(t.memberCount, 'member')].filter(Boolean).join(' · ')}
                </p>
              </div>
            </Link>
          ))}
        </div>
      )}

      {creating && (
        <Modal title="New trip" onClose={() => setCreating(false)}>
          <TripForm onSubmit={(b) => create.mutate(b)} submitLabel="Create trip" busy={create.isPending} error={create.error?.message} />
        </Modal>
      )}
    </div>
  );
}

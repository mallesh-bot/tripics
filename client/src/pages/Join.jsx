import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api.js';
import { dateRange } from '../lib/format.js';
import { Spinner } from '../components/ui.jsx';
import { Landing, SignIn } from './Login.jsx';

export function PrivacyNote() {
  return (
    <div className="privacy-note">
      <strong>How Tripics handles your photos</strong>
      <ul>
        <li>Everything you upload is stored in original quality in the trip owner's Google Drive, not yours.</li>
        <li>Faces are grouped into people inside this trip only, never compared with other trips. You can opt out any time from Members.</li>
        <li>Signing in shares only your name, email and profile photo. Tripics can't see your Drive or Gmail.</li>
      </ul>
    </div>
  );
}

export default function Join({ signedOut }) {
  const { token } = useParams();
  const token2 = token || window.location.pathname.split('/join/')[1];
  const nav = useNavigate();
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const inv = useQuery({ queryKey: ['invite', token2], queryFn: () => api.get(`/api/invites/${token2}`), enabled: !signedOut, retry: false });

  if (signedOut) {
    return (
      <Landing title="You're invited.">
        <p>Sign in to see the trip and join it.</p>
        <SignIn returnTo={`/join/${token2}`} />
        <p className="landing-fine">
          Your uploads are kept in the trip owner's Google Drive, and faces are grouped inside this trip only. <Link to="/privacy">How it works</Link>
        </p>
      </Landing>
    );
  }

  async function join() {
    setBusy(true);
    setErr('');
    try {
      const r = await api.post(`/api/invites/${token2}/accept`);
      qc.invalidateQueries({ queryKey: ['trips'] });
      if (r.status === 'pending') {
        setErr('');
        inv.refetch();
      } else nav(`/t/${r.tripId}`);
    } catch (e) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="page narrow">
      <div className="card join-card">
        {inv.isLoading ? (
          <Spinner />
        ) : inv.error ? (
          <>
            <h1>Invite unavailable</h1>
            <p className="error-text">{inv.error.message}</p>
            <Link to="/" className="btn">Go to my trips</Link>
          </>
        ) : (
          <>
            <p className="muted small">{inv.data.invitedBy} invited you to</p>
            <h1>{inv.data.trip.name}</h1>
            {(inv.data.trip.startDate || inv.data.trip.endDate) && <p className="muted">{dateRange(inv.data.trip.startDate, inv.data.trip.endDate)}</p>}
            {inv.data.trip.description && <p>{inv.data.trip.description}</p>}
            <p>
              You'll join as <span className={`role role-${inv.data.role}`}>{inv.data.role}</span>{' '}
              {inv.data.role === 'editor' ? '— you can upload and download.' : '— you can view and download.'}
            </p>
            <PrivacyNote />
            {inv.data.membership?.status === 'active' ? (
              <Link to={`/t/${inv.data.trip.id}`} className="btn btn-primary">
                You're already in. Open trip
              </Link>
            ) : inv.data.membership?.status === 'pending' ? (
              <p className="notice">Request sent. An admin needs to approve you.</p>
            ) : (
              <button className="btn btn-primary btn-lg" onClick={join} disabled={busy}>
                {busy ? 'Joining…' : 'Join trip'}
              </button>
            )}
            {inv.data.requiresApproval && !inv.data.membership && <p className="muted small">An admin approves new members for this trip.</p>}
            {err && <p className="error-text">{err}</p>}
          </>
        )}
      </div>
    </div>
  );
}

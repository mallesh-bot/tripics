import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError, downloadZip, faceUrl, thumbUrl } from '../api.js';
import Gallery from '../components/Gallery.jsx';
import Viewer from '../components/Viewer.jsx';
import { Empty, FaceThumb, Icon, Modal, Spinner, useToast } from '../components/ui.jsx';
import { duration, plural } from '../lib/format.js';

function usePeople(tripId) {
  return useQuery({ queryKey: ['people', tripId], queryFn: () => api.get(`/api/trips/${tripId}/people`) });
}

// "Find photos of me": upload a selfie, see matching photos and the moments in videos.
function SelfieSearch({ trip, role, userId }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  const [playing, setPlaying] = useState(null);

  async function search(file) {
    if (!file) return;
    setBusy(true);
    setResult(null);
    try {
      const res = await fetch(`/api/trips/${trip.id}/selfie`, {
        method: 'POST',
        headers: { 'x-tripics': '1', 'content-type': file.type || 'application/octet-stream' },
        body: file,
      });
      const data = await res.json();
      if (!res.ok) throw new ApiError(res.status, data);
      const ids = data.matches.map((m) => m.mediaId);
      const media = ids.length ? (await api.get(`/api/trips/${trip.id}/media?ids=${ids.join(',')}&limit=1000`)).items : [];
      const byId = new Map(media.map((m) => [m.id, m]));
      setResult(data.matches.filter((m) => byId.has(m.mediaId)).map((m) => ({ ...m, item: byId.get(m.mediaId) })));
    } catch (e) {
      toast(e.message, 'error');
    } finally {
      setBusy(false);
    }
  }

  const photoIds = result?.filter((m) => m.item.kind === 'photo').map((m) => m.mediaId) || [];
  const videos = result?.filter((m) => m.item.kind === 'video') || [];
  return (
    <section className="card">
      <label className="btn btn-primary">
        <Icon name="user" size={16} /> {busy ? 'Searching…' : 'Find photos of me'}
        <input type="file" accept="image/*" hidden disabled={busy} onChange={(e) => (search(e.target.files[0]), (e.target.value = ''))} />
      </label>
      <p className="muted small">Pick a clear selfie. It is used for this search and not saved.</p>
      {result && !result.length && <p className="notice">No matches in this trip yet.</p>}
      {videos.map((m) => (
        <div key={m.mediaId} className="row-inline wrap">
          <span className="muted small">{plural(m.moments.length, 'moment')} in a video</span>
          {m.moments.map((x) => (
            <button key={x.faceId} className="btn btn-sm" onClick={() => setPlaying({ item: m.item, startAt: x.startMs })}>
              <img src={faceUrl(x.faceId)} alt="" width={40} height={40} />
              {duration(x.startMs / 1000)}–{duration(x.endMs / 1000)}
            </button>
          ))}
        </div>
      ))}
      {photoIds.length > 0 && <Gallery tripId={trip.id} role={role} userId={userId} filters={{ ids: photoIds.join(',') }} archived={trip.archived} />}
      {playing && (
        <Viewer items={[playing.item]} index={0} onIndex={() => {}} onClose={() => setPlaying(null)} onDeleted={() => setPlaying(null)} tripId={trip.id} startAt={playing.startAt} />
      )}
    </section>
  );
}

export function PeopleTab({ trip, role, me, userId }) {
  const q = usePeople(trip.id);
  if (q.isLoading) return <Spinner />;
  const people = q.data.people;
  const mine = people.find((p) => p.isMe);
  return (
    <div>
      <SelfieSearch trip={trip} role={role} userId={userId} />
      {mine ? (
        <div className="me-card">
          <FaceThumb faceId={mine.coverFaceId} size={64} />
          <div>
            <strong>Photos of me</strong>
            <div className="muted small">{plural(mine.count, 'photo')}</div>
          </div>
          <Link className="btn btn-sm" to={`/t/${trip.id}/people/${mine.id}`}>
            View
          </Link>
          <button className="btn btn-sm btn-primary" onClick={() => downloadZip(trip.id, { me: 1 })}>
            <Icon name="download" size={16} /> Download
          </button>
        </div>
      ) : me.faceOptOut ? (
        <p className="notice">You've turned off face grouping for yourself in this trip. Change it in Members.</p>
      ) : (
        people.length > 0 && <p className="notice">Find yourself below and tap <strong>This is me</strong> to get a one-tap "Photos of me" download.</p>
      )}

      {!people.length ? (
        <Empty icon="people" title="No people yet">
          <p>Faces are found on the server after upload. A person appears here once they are in at least two photos or videos.</p>
        </Empty>
      ) : (
        <div className="people-grid">
          {people.map((p) => (
            <Link key={p.id} to={`/t/${trip.id}/people/${p.id}`} className="person">
              <FaceThumb faceId={p.coverFaceId} size={96} name={p.name} />
              <span className="person-name">{p.isMe ? `${p.name || 'Me'} (me)` : p.name || <span className="muted">Add name</span>}</span>
              <span className="muted small">{plural(p.count, 'photo')}</span>
            </Link>
          ))}
        </div>
      )}
      {role === 'admin' && <p className="muted small center">Grouping looks off? Use “Re-run face grouping” from the trip menu. Your manual fixes are kept.</p>}
    </div>
  );
}

function PersonPicker({ tripId, excludeId, title, onPick, onClose, allowNew }) {
  const q = usePeople(tripId);
  return (
    <Modal title={title} onClose={onClose} wide>
      {q.isLoading ? (
        <Spinner />
      ) : (
        <div className="people-grid compact">
          {allowNew && (
            <button className="person" onClick={() => onPick('new')}>
              <span className="face face-empty" style={{ width: 72, height: 72 }}>
                <Icon name="plus" size={28} />
              </span>
              <span className="person-name">New person</span>
            </button>
          )}
          {q.data.people
            .filter((p) => p.id !== excludeId)
            .map((p) => (
              <button key={p.id} className="person" onClick={() => onPick(p.id)}>
                <FaceThumb faceId={p.coverFaceId} size={72} />
                <span className="person-name">{p.name || <span className="muted">Unnamed</span>}</span>
                <span className="muted small">{plural(p.count, 'photo')}</span>
              </button>
            ))}
        </div>
      )}
    </Modal>
  );
}

export function PersonView({ trip, role, userId, me }) {
  const { personId: pid } = useParams();
  const personId = Number(pid);
  const qc = useQueryClient();
  const nav = useNavigate();
  const toast = useToast();
  const [editingName, setEditingName] = useState(false);
  const [name, setName] = useState('');
  const [fixing, setFixing] = useState(false);
  const [merging, setMerging] = useState(false);
  const [moving, setMoving] = useState(null);
  const q = useQuery({ queryKey: ['person', personId], queryFn: () => api.get(`/api/people/${personId}`), retry: false });
  const canEdit = role !== 'viewer' && !trip.archived;

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['person'] });
    qc.invalidateQueries({ queryKey: ['people', trip.id] });
    qc.invalidateQueries({ queryKey: ['media', trip.id] });
    qc.invalidateQueries({ queryKey: ['days', trip.id] });
  };
  const run = async (fn, msg) => {
    try {
      const r = await fn();
      if (msg) toast(msg);
      refresh();
      return r;
    } catch (e) {
      toast(e.message, 'error');
    }
  };

  if (q.isLoading) return <Spinner />;
  if (q.error)
    return (
      <Empty icon="people" title="Person not found">
        <Link to={`/t/${trip.id}/people`}>Back to people</Link>
      </Empty>
    );
  const p = q.data;
  const cover = p.coverFaceId && p.faces.some((f) => f.id === p.coverFaceId && f.hasThumb) ? p.coverFaceId : p.faces.find((f) => f.hasThumb)?.id;

  return (
    <div>
      <Link to={`/t/${trip.id}/people`} className="backlink">
        <Icon name="back" size={16} /> People
      </Link>
      <div className="person-head">
        <FaceThumb faceId={cover} size={88} />
        <div className="person-head-main">
          {editingName ? (
            <form
              className="row-inline"
              onSubmit={async (e) => {
                e.preventDefault();
                await run(() => api.patch(`/api/people/${personId}`, { name }), 'Name saved');
                setEditingName(false);
              }}
            >
              <input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="Name" maxLength={60} autoFocus />
              <button className="btn btn-primary btn-sm">Save</button>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setEditingName(false)}>
                Cancel
              </button>
            </form>
          ) : (
            <h2 className="row-inline">
              {p.name || <span className="muted">Unnamed person</span>}
              {canEdit && (
                <button
                  className="iconbtn"
                  aria-label="Rename"
                  onClick={() => {
                    setName(p.name || '');
                    setEditingName(true);
                  }}
                >
                  <Icon name="edit" size={18} />
                </button>
              )}
            </h2>
          )}
          <p className="muted small">
            {plural(p.count, 'photo')}
            {p.claimedBy && ` · ${p.isMe ? 'This is you' : `This is ${p.claimedBy.name}`}`}
          </p>
          <div className="row-inline wrap">
            {p.isMe ? (
              <button className="btn btn-sm" onClick={() => run(() => api.del(`/api/trips/${trip.id}/people/${personId}/claim`), 'Unclaimed')}>
                Not me
              </button>
            ) : (
              !p.claimedBy &&
              me.isMember &&
              !me.faceOptOut && (
                <button className="btn btn-sm btn-primary" onClick={() => run(() => api.post(`/api/trips/${trip.id}/people/${personId}/claim`), 'Claimed. "Photos of me" is ready.')}>
                  <Icon name="user" size={16} /> This is me
                </button>
              )
            )}
            <button className="btn btn-sm" onClick={() => downloadZip(trip.id, { personId })}>
              <Icon name="download" size={16} /> Download all
            </button>
            {canEdit && (
              <>
                <button className="btn btn-sm" onClick={() => setMerging(true)}>
                  Merge into…
                </button>
                <button className={`btn btn-sm ${fixing ? 'btn-primary' : ''}`} onClick={() => setFixing((v) => !v)}>
                  {fixing ? 'Done fixing' : 'Fix faces'}
                </button>
              </>
            )}
          </div>
        </div>
      </div>

      {fixing && (
        <section className="card">
          <p className="muted small">Tap a face that isn't {p.name || 'this person'} to move it, or mark it as not a face. Your fixes are never undone by automatic grouping.</p>
          <div className="faces-fix">
            {p.faces.map((f) => (
              <div key={f.id} className="face-fix">
                <img src={`/api/faces/${f.id}/thumb`} alt="" width={84} height={84} loading="lazy" onError={(e) => (e.currentTarget.src = thumbUrl(f.mediaId))} />
                <div className="face-fix-actions">
                  <button className="btn btn-xs" onClick={() => setMoving(f.id)}>
                    Move
                  </button>
                  <button className="btn btn-xs btn-ghost" onClick={() => run(() => api.patch(`/api/faces/${f.id}`, { notFace: true }), 'Removed')}>
                    Not a face
                  </button>
                  {f.id !== cover && (
                    <button className="btn btn-xs btn-ghost" title="Use as cover" onClick={() => run(() => api.patch(`/api/people/${personId}`, { coverFaceId: f.id }), 'Cover updated')}>
                      <Icon name="star" size={14} />
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      <Gallery tripId={trip.id} role={role} userId={userId} filters={{ person: String(personId) }} archived={trip.archived} emptyTitle="No photos" />

      {merging && (
        <PersonPicker
          tripId={trip.id}
          excludeId={personId}
          title={`Merge ${p.name || 'this person'} into…`}
          onClose={() => setMerging(false)}
          onPick={async (into) => {
            setMerging(false);
            const r = await run(() => api.post(`/api/people/${personId}/merge`, { intoId: into }), 'Merged');
            if (r) nav(`/t/${trip.id}/people/${r.personId}`, { replace: true });
          }}
        />
      )}
      {moving && (
        <PersonPicker
          tripId={trip.id}
          excludeId={personId}
          allowNew
          title="Move this face to…"
          onClose={() => setMoving(null)}
          onPick={async (target) => {
            const faceId = moving;
            setMoving(null);
            await run(() => api.patch(`/api/faces/${faceId}`, target === 'new' ? { newPerson: true } : { personId: target }), 'Face moved');
            if (p.faces.length <= 1) nav(`/t/${trip.id}/people`, { replace: true });
          }}
        />
      )}
    </div>
  );
}

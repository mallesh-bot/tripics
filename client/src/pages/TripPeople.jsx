import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, downloadZip, faceUrl, thumbUrl } from '../api.js';
import Gallery from '../components/Gallery.jsx';
import { Empty, FaceThumb, Icon, Modal, Spinner, useBackToClose, useToast } from '../components/ui.jsx';
import { plural } from '../lib/format.js';
import { FaceSwitch } from './TripMembers.jsx';

function usePeople(tripId) {
  return useQuery({ queryKey: ['people', tripId], queryFn: () => api.get(`/api/trips/${tripId}/people`) });
}


export function PeopleTab({ trip, role, me }) {
  const q = usePeople(trip.id);
  const qc = useQueryClient();
  const toast = useToast();
  const [picked, setPicked] = useState(null); // ids ticked for deletion; null when not selecting
  useBackToClose(() => setPicked(null), Boolean(picked));
  if (!trip.facesOn)
    return trip.isOwner ? (
      <FaceSwitch trip={trip} />
    ) : (
      <Empty icon="people" title="Face grouping is off">
        <p>{trip.ownerName} can turn it on to group this trip's photos by person.</p>
      </Empty>
    );
  if (q.isLoading) return <Spinner />;
  const people = q.data.people;
  const mine = people.find((p) => p.isMe);
  const canDelete = role === 'admin' && !trip.archived;
  const toggle = (id) =>
    setPicked((s) => {
      const next = new Set(s);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  async function deletePicked() {
    const known = people.filter((p) => picked.has(p.id) && (p.name || p.claimedBy)).map((p) => p.name || p.claimedBy.name);
    const warning = known.length ? `\n\nThis includes ${known.join(', ')}.` : '';
    if (!confirm(`Remove ${plural(picked.size, 'person', 'people')}? This can't be undone. All their photos stay in the album.${warning}`)) return;
    try {
      const r = await api.post(`/api/trips/${trip.id}/people/delete`, { ids: [...picked] });
      toast(`Removed ${plural(r.deleted, 'person', 'people')}. Their photos are still in the album.`);
      setPicked(null);
    } catch (e) {
      toast(e.message, 'error');
    }
    for (const key of ['people', 'media', 'days']) qc.invalidateQueries({ queryKey: [key, trip.id] });
    qc.invalidateQueries({ queryKey: ['person'] });
  }
  return (
    <div>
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

      {canDelete && people.length > 0 && (
        <div className="gallery-tools people-tools">
          <span />
          <button className={`btn btn-sm ${picked ? 'btn-primary' : 'btn-ghost'}`} onClick={() => setPicked(picked ? null : new Set())}>
            <Icon name="select" size={16} /> {picked ? 'Done' : 'Select'}
          </button>
        </div>
      )}
      {!people.length ? (
        <Empty icon="people" title="No people yet">
          <p>Faces are found on the server after upload. A person appears here once they are in at least two photos or videos.</p>
        </Empty>
      ) : (
        <div className="people-grid">
          {people.map((p) => (
            <Link
              key={p.id}
              to={`/t/${trip.id}/people/${p.id}`}
              className={`person ${picked?.has(p.id) ? 'selected' : ''}`}
              {...(picked && {
                role: 'button',
                'aria-pressed': picked.has(p.id),
                onClick: (e) => {
                  e.preventDefault();
                  toggle(p.id);
                },
              })}
            >
              <FaceThumb faceId={p.coverFaceId} size={148} name={p.name} />
              {picked && (
                <span className="tile-check" aria-hidden="true">
                  {picked.has(p.id) && <Icon name="check" size={14} strokeWidth={3} />}
                </span>
              )}
              <span className="person-name">
                {p.isMe ? `${p.name || 'Me'} (me)` : p.name || (picked ? <span className="muted">Unnamed</span> : <span className="add-name">Add name</span>)}
              </span>
              <span className="muted small">{plural(p.count, 'photo')}</span>
            </Link>
          ))}
        </div>
      )}
      {picked && (
        <div className="selbar">
          <span>{picked.size ? `${picked.size} selected` : 'Tap people to remove'}</span>
          <div className="selbar-actions">
            <button className="btn btn-sm btn-danger" disabled={!picked.size} onClick={deletePicked}>
              <Icon name="trash" size={16} /> Remove
            </button>
          </div>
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
  const [choosing, setChoosing] = useState(false);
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
        {trip.archived || !cover ? (
          <FaceThumb key={cover} faceId={cover} size={132} />
        ) : (
          <button className="face-edit" onClick={() => setChoosing(true)} aria-label="Change this person's photo" title="Change photo">
            <FaceThumb key={cover} faceId={cover} size={132} />
            <span aria-hidden="true">
              <Icon name="edit" size={17} />
            </span>
          </button>
        )}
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
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      <Gallery key={personId} tripId={trip.id} role={role} userId={userId} filters={{ person: String(personId) }} archived={trip.archived} emptyTitle="No photos" />

      {choosing && (
        <Modal title="Choose a photo" onClose={() => setChoosing(false)} wide>
          <p className="muted small">Everyone in the trip sees the photo you pick.</p>
          <div className="pick-grid faces">
            {p.faces
              .filter((f) => f.hasThumb)
              .sort((a, b) => b.score - a.score)
              .map((f) => (
                <button
                  key={f.id}
                  className={`pick ${f.id === cover ? 'selected' : ''}`}
                  aria-label="Use this photo"
                  onClick={async () => {
                    if (await run(() => api.patch(`/api/people/${personId}`, { coverFaceId: f.id }), 'Photo changed')) setChoosing(false);
                  }}
                >
                  <img src={faceUrl(f.id)} alt="" loading="lazy" />
                </button>
              ))}
          </div>
        </Modal>
      )}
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

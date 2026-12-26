import { useEffect, useRef, useState } from 'react';
import { Link, NavLink, Route, Routes, useNavigate, useParams, useSearchParams, useLocation } from 'react-router-dom';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, downloadZip, thumbUrl } from '../api.js';
import { useMe } from '../App.jsx';
import AlbumIntro from '../components/AlbumIntro.jsx';
import Gallery, { savedScroll } from '../components/Gallery.jsx';
import { Empty, FaceThumb, Field, Icon, Menu, Modal, Spinner, useToast } from '../components/ui.jsx';
import { bytes, dateRange, dayLabel, plural } from '../lib/format.js';
import { filesFromDrop, uploader } from '../lib/uploader.js';
import { TripForm } from './Trips.jsx';
import { PeopleTab, PersonView } from './TripPeople.jsx';
import MembersTab from './TripMembers.jsx';

export function useTrip(tripId) {
  return useQuery({ queryKey: ['trip', tripId], queryFn: () => api.get(`/api/trips/${tripId}`) });
}

function Filters({ tripId, uploaders, value, onChange }) {
  const people = useQuery({ queryKey: ['people', tripId], queryFn: () => api.get(`/api/trips/${tripId}/people`) });
  const days = useQuery({ queryKey: ['days', tripId, {}], queryFn: () => api.get(`/api/trips/${tripId}/days`) });
  const set = (k) => (e) => onChange({ ...value, [k]: e.target.value });
  const active = Object.values(value).some(Boolean);
  return (
    <div className="filters">
      <button className={`btn liked-filter ${value.liked ? 'on' : ''}`} aria-pressed={Boolean(value.liked)} onClick={() => onChange({ ...value, liked: value.liked ? '' : '1' })}>
        <Icon name="heart" size={17} className="liked" /> Liked
      </button>
      <select className="select" value={value.kind || ''} onChange={set('kind')} aria-label="Media type">
        <option value="">Photos &amp; videos</option>
        <option value="photo">All photos</option>
        <option value="photo-vertical">Vertical photos</option>
        <option value="photo-horizontal">Horizontal photos</option>
        <option value="video">All videos</option>
        <option value="video-vertical">Vertical videos</option>
        <option value="video-horizontal">Horizontal videos</option>
      </select>
      <select className="select" value={value.uploader || ''} onChange={set('uploader')} aria-label="Uploader">
        <option value="">Everyone</option>
        {uploaders.map((u) => (
          <option key={u.id} value={u.id}>
            {u.name} ({u.n})
          </option>
        ))}
      </select>
      {people.data?.people?.length > 0 && (
        <select className="select" value={value.person || ''} onChange={set('person')} aria-label="Person">
          <option value="">Any person</option>
          {people.data.people.map((p) => (
            <option key={p.id} value={p.id}>
              {p.isMe ? 'Me' : p.name || `Unnamed (${p.count})`}
            </option>
          ))}
        </select>
      )}
      {days.data?.days?.length > 1 && (
        <select className="select" value={value.day || ''} onChange={set('day')} aria-label="Day">
          <option value="">All days</option>
          {days.data.days.map((d) => (
            <option key={d.day} value={d.day}>
              {dayLabel(d.day)} ({d.n})
            </option>
          ))}
        </select>
      )}
      {active && (
        <button className="btn btn-sm btn-ghost" onClick={() => onChange({})}>
          Clear
        </button>
      )}
    </div>
  );
}

/** The people in this trip, on its cover. */
function CoverFaces({ tripId }) {
  const q = useQuery({ queryKey: ['people', tripId], queryFn: () => api.get(`/api/trips/${tripId}/people`) });
  const people = (q.data?.people || []).filter((p) => p.coverFaceId).slice(0, 7);
  if (!people.length) return null;
  return (
    <div className="cover-faces">
      {people.map((p) => (
        <Link key={p.id} to={`/t/${tripId}/people/${p.id}`} aria-label={`Photos of ${p.name || 'this person'}`} title={p.name || undefined}>
          <FaceThumb faceId={p.coverFaceId} size={46} />
        </Link>
      ))}
    </div>
  );
}

function BannerPicker({ tripId, current, onPick, onClose }) {
  const [kind, setKind] = useState('photo-horizontal'); // wide photos suit the banner best
  const q = useInfiniteQuery({
    queryKey: ['media', tripId, 'banner', kind],
    queryFn: ({ pageParam }) => api.get(`/api/trips/${tripId}/media?kind=${kind}&limit=60${pageParam ? `&cursor=${pageParam}` : ''}`),
    initialPageParam: null,
    getNextPageParam: (last) => last.nextCursor,
  });
  const items = q.data?.pages.flatMap((p) => p.items).filter((i) => i.hasThumb) || [];
  return (
    <Modal title="Choose a banner" onClose={onClose} wide>
      <div className="stack">
        <select className="select" value={kind} onChange={(e) => setKind(e.target.value)} aria-label="Which photos">
          <option value="photo-horizontal">Horizontal photos (fit best)</option>
          <option value="photo">All photos</option>
        </select>
        {q.isLoading ? (
          <Spinner />
        ) : q.error && !items.length ? (
          <p className="error-text">{q.error.message}</p>
        ) : !items.length ? (
          <Empty title="No photos here">{kind !== 'photo' && <p>Choose "All photos" above.</p>}</Empty>
        ) : (
          <div className="pick-grid">
            {items.map((i) => (
              <button key={i.id} className={`pick ${i.id === current ? 'selected' : ''}`} onClick={() => onPick(i.id)} aria-label={`Use the photo from ${i.takenAt || 'this trip'}`}>
                <img src={thumbUrl(i.id)} alt="" loading="lazy" />
              </button>
            ))}
          </div>
        )}
        {q.hasNextPage && (
          <button className="btn" onClick={() => q.fetchNextPage()} disabled={q.isFetchingNextPage}>
            {q.isFetchingNextPage ? 'Loading…' : 'Show more'}
          </button>
        )}
      </div>
    </Modal>
  );
}

function PhotosTab({ trip, role, uploaders, userId, onUpload }) {
  const [params, setParams] = useSearchParams();
  const filters = Object.fromEntries(['liked', 'kind', 'uploader', 'person', 'day'].map((k) => [k, params.get(k) || '']));
  const canUpload = role !== 'viewer' && !trip.archived;
  return (
    <>
      {trip.itemCount > 0 && <Filters tripId={trip.id} uploaders={uploaders} value={filters} onChange={(f) => setParams(Object.fromEntries(Object.entries(f).filter(([, v]) => v)), { replace: true })} />}
      <Gallery
        tripId={trip.id}
        role={role}
        userId={userId}
        filters={filters}
        archived={trip.archived}
        emptyTitle={filters.liked ? 'No liked photos here yet' : Object.values(filters).some(Boolean) ? 'Nothing matches these filters' : 'No photos yet'}
        emptyBody={
          filters.liked ? (
            <p>Open a photo or video and tap the heart. Only you can see what you liked.</p>
          ) : !Object.values(filters).some(Boolean) &&
          (canUpload ? (
            <>
              <p>Drop photos and videos here, or pick them from your phone. They're stored in full original quality.</p>
              <button className="btn btn-primary" onClick={onUpload}>
                <Icon name="upload" size={18} /> Upload
              </button>
            </>
          ) : (
            <p>When members upload photos, they'll show up here.</p>
          ))
        }
      />
    </>
  );
}

export default function Trip() {
  const { tripId: tid } = useParams();
  const tripId = Number(tid);
  const me = useMe().data;
  const qc = useQueryClient();
  const nav = useNavigate();
  const toast = useToast();
  const tripQ = useTrip(tripId);
  const fileInput = useRef();
  const folderInput = useRef();
  const [dragging, setDragging] = useState(false);
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [confirmName, setConfirmName] = useState('');
  const [banner, setBanner] = useState(false);
  const { pathname, key } = useLocation();
  const [opening] = useState(() => /^\/t\/\d+\/?$/.test(pathname) && !savedScroll.has(key)); // only when arriving at the photos, not from a tab or by going back

  const trip = tripQ.data?.trip;
  const role = trip?.role;
  const canUpload = role && role !== 'viewer' && !trip.archived;

  // Drag and drop anywhere on the page (desktop).
  useEffect(() => {
    if (!canUpload) return;
    let depth = 0;
    const enter = (e) => {
      if (![...(e.dataTransfer?.types || [])].includes('Files')) return;
      e.preventDefault();
      depth++;
      setDragging(true);
    };
    const leave = () => {
      depth = Math.max(0, depth - 1);
      if (!depth) setDragging(false);
    };
    const over = (e) => e.preventDefault();
    const drop = async (e) => {
      e.preventDefault();
      depth = 0;
      setDragging(false);
      const files = await filesFromDrop(e.dataTransfer);
      addFiles(files);
    };
    window.addEventListener('dragenter', enter);
    window.addEventListener('dragleave', leave);
    window.addEventListener('dragover', over);
    window.addEventListener('drop', drop);
    return () => {
      window.removeEventListener('dragenter', enter);
      window.removeEventListener('dragleave', leave);
      window.removeEventListener('dragover', over);
      window.removeEventListener('drop', drop);
    };
  }); // eslint-disable-line react-hooks/exhaustive-deps

  function addFiles(list) {
    const files = [...list];
    const tooBig = files.filter((f) => f.size > me.maxFileBytes);
    const ok = files.filter((f) => f.size <= me.maxFileBytes);
    const n = uploader.add(tripId, ok);
    const waiting = ok.filter(uploader.isMedia).length - n; // add() ignores files still in the upload list
    if (tooBig.length) toast(`${plural(tooBig.length, 'file')} over ${bytes(me.maxFileBytes)} skipped`, 'error');
    if (n) toast(`Uploading ${plural(n, 'file')}`);
    if (waiting) toast(`${plural(waiting, 'file is', 'files are')} already in the upload list`);
    else if (!n && files.length && !tooBig.length) toast('No photos or videos found in that selection', 'error');
  }

  const update = useMutation({
    mutationFn: (body) => api.patch(`/api/trips/${tripId}`, body),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['trip', tripId] });
      qc.invalidateQueries({ queryKey: ['trips'] });
      setEditing(false);
      setBanner(false);
    },
    onError: (e) => toast(e.message, 'error'),
  });

  async function recluster() {
    try {
      const r = await api.post(`/api/trips/${tripId}/recluster`);
      toast(`Regrouped ${plural(r.faces, 'face')} into ${plural(r.people, 'person', 'people')}`);
      qc.invalidateQueries({ queryKey: ['people', tripId] });
    } catch (e) {
      toast(e.message, 'error');
    }
  }
  async function leave() {
    if (!confirm(`Leave ${trip.name}? You'll need a new invite to come back.`)) return;
    try {
      await api.del(`/api/trips/${tripId}/members/${me.user.id}`);
      qc.invalidateQueries({ queryKey: ['trips'] });
      nav('/');
    } catch (e) {
      toast(e.message, 'error');
    }
  }
  async function del() {
    try {
      await api.del(`/api/trips/${tripId}`, { confirm: confirmName });
      qc.invalidateQueries({ queryKey: ['trips'] });
      toast('Trip deleted. Originals are in the Drive trash.');
      nav('/', { replace: true });
    } catch (e) {
      toast(e.message, 'error');
    }
  }

  if (tripQ.isLoading) return <div className="page"><Spinner /></div>;
  if (tripQ.error) return <div className="page"><h1>Trip not found</h1><p className="muted">{tripQ.error.message}</p></div>;

  return (
    <div className="page page-trip">
      {opening && trip.itemCount >= 3 && <AlbumIntro tripId={tripId} name={trip.name} />}
      <header className="cover">
        <img src={trip.coverMediaId ? thumbUrl(trip.coverMediaId, 1600) : '/landing/meadow-soft.jpg'} alt="" />
        <div className="cover-text">
          <h1>{trip.name}</h1>
          <p>
            {[dateRange(trip.startDate, trip.endDate), trip.itemCount ? plural(trip.itemCount, 'item') : 'No photos yet', trip.totalBytes > 0 && bytes(trip.totalBytes)].filter(Boolean).join(', ')}
            {trip.archived && ' (archived, read-only)'}
          </p>
          <CoverFaces tripId={tripId} />
        </div>
        <div className="cover-actions">
          {canUpload && (
            <>
              <button className="btn btn-primary" onClick={() => fileInput.current.click()}>
                <Icon name="upload" size={18} /> Add photos
              </button>
              <input ref={fileInput} type="file" multiple accept="image/*,video/*,.heic,.heif,.mov,.dng" hidden onChange={(e) => (addFiles(e.target.files), (e.target.value = ''))} />
              <input ref={folderInput} type="file" webkitdirectory="" directory="" multiple hidden onChange={(e) => (addFiles(e.target.files), (e.target.value = ''))} />
            </>
          )}
          <Menu
            items={[
              canUpload && { label: 'Upload a folder', icon: 'folder', onClick: () => folderInput.current.click() },
              trip.itemCount > 0 && { label: 'Download whole trip', icon: 'download', onClick: () => downloadZip(tripId, { all: 1 }) },
              role === 'admin' && !trip.archived && { label: 'Edit trip', icon: 'edit', onClick: () => setEditing(true) },
              role === 'admin' && !trip.archived && trip.itemCount > 0 && { label: 'Change banner', icon: 'photos', onClick: () => setBanner(true) },
              role === 'admin' && !trip.archived && trip.facesOn && { label: 'Re-run face grouping', icon: 'refresh', onClick: recluster },
              role === 'admin' && { label: trip.archived ? 'Unarchive' : 'Archive (read-only)', icon: 'archive', onClick: () => update.mutate({ archived: !trip.archived }) },
              tripQ.data.me.isMember && !trip.isOwner && { label: 'Leave trip', icon: 'logout', onClick: leave },
              trip.isOwner && { label: 'Delete trip', icon: 'trash', danger: true, onClick: () => setDeleting(true) },
            ]}
          />
        </div>
      </header>

      {!trip.ownerDriveConnected && !trip.isOwner && <p className="notice">Uploads and original downloads are paused until {trip.ownerName} reconnects Google Drive.</p>}

      <nav className="tabs">
        <NavLink end to={`/t/${tripId}`} className="tab">
          <Icon name="photos" size={18} /> Photos
        </NavLink>
        <NavLink to={`/t/${tripId}/people`} className="tab">
          <Icon name="people" size={18} /> People
        </NavLink>
        <NavLink to={`/t/${tripId}/members`} className="tab">
          <Icon name="members" size={18} /> Members
        </NavLink>
      </nav>

      <Routes>
        <Route index element={<PhotosTab trip={trip} role={role} uploaders={tripQ.data.uploaders} userId={me.user.id} onUpload={() => fileInput.current?.click()} />} />
        <Route path="people" element={<PeopleTab trip={trip} role={role} me={tripQ.data.me} />} />
        <Route path="people/:personId" element={<PersonView trip={trip} role={role} userId={me.user.id} me={tripQ.data.me} />} />
        <Route path="members" element={<MembersTab trip={trip} role={role} me={tripQ.data.me} userId={me.user.id} />} />
      </Routes>

      {dragging && (
        <div className="dropzone">
          <div>
            <Icon name="upload" size={48} />
            <p>Drop photos, videos or folders to upload to {trip.name}</p>
          </div>
        </div>
      )}

      {editing && (
        <Modal title="Edit trip" onClose={() => setEditing(false)}>
          <TripForm initial={trip} onSubmit={(b) => update.mutate(b)} submitLabel="Save" busy={update.isPending} error={update.error?.message} />
        </Modal>
      )}
      {banner && <BannerPicker tripId={tripId} current={trip.coverMediaId} onClose={() => setBanner(false)} onPick={(id) => update.mutate({ coverMediaId: id }, { onSuccess: () => toast('Banner changed') })} />}
      {deleting && (
        <Modal
          title="Delete trip"
          onClose={() => setDeleting(false)}
          footer={
            <>
              <button className="btn btn-ghost" onClick={() => setDeleting(false)}>
                Cancel
              </button>
              <button className="btn btn-danger" disabled={confirmName.trim() !== trip.name} onClick={del}>
                Delete forever
              </button>
            </>
          }
        >
          <p>
            This deletes the trip, its members, people and thumbnails. The {plural(trip.itemCount, 'original')} ({bytes(trip.totalBytes)}) move to your Google Drive trash.
          </p>
          <Field label={`Type "${trip.name}" to confirm`}>
            <input className="input" value={confirmName} onChange={(e) => setConfirmName(e.target.value)} autoComplete="off" />
          </Field>
        </Modal>
      )}
    </div>
  );
}

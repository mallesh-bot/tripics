import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api, originalUrl, playUrl, thumbUrl } from '../api.js';
import { bytes, dateTime, duration } from '../lib/format.js';
import { Avatar, Icon, Spinner, useBackToClose, useToast } from './ui.jsx';

export default function Viewer({ items, index, onIndex, onClose, onDeleted, onBanner, onLike, tripId, total, startAt }) {
  const item = items[index];
  const toast = useToast();
  useBackToClose(onClose);
  const [info, setInfo] = useState(() => window.innerWidth > 1000);
  const [showFaces, setShowFaces] = useState(false);
  const [zoom, setZoom] = useState({ s: 1, x: 0, y: 0 });
  const [videoError, setVideoError] = useState(false);
  const touch = useRef(null);
  const drag = useRef(null);
  const video = useRef(null);
  const seek = (ms) => {
    if (!video.current) return;
    video.current.currentTime = ms / 1000;
    video.current.play().catch(() => {});
  };

  const detail = useQuery({ queryKey: ['mediaItem', item.id], queryFn: () => api.get(`/api/media/${item.id}`) });

  const go = (d) => {
    const n = index + d;
    if (n >= 0 && n < items.length) onIndex(n);
  };

  useEffect(() => {
    setZoom({ s: 1, x: 0, y: 0 });
    setVideoError(false);
  }, [item.id]);

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'ArrowRight') go(1);
      else if (e.key === 'ArrowLeft') go(-1);
      else if (e.key === 'Escape') onClose();
      else if (e.key === 'i') setInfo((v) => !v);
    };
    document.addEventListener('keydown', onKey);
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = '';
    };
  });

  // Preload neighbours.
  useEffect(() => {
    for (const d of [1, -1, 2]) {
      const n = items[index + d];
      if (n?.kind === 'photo' && n.hasThumb) new Image().src = thumbUrl(n.id, 1600);
    }
  }, [index, items]);

  function onTouchStart(e) {
    if (e.touches.length === 1) touch.current = { x: e.touches[0].clientX, y: e.touches[0].clientY, t: Date.now() };
    else touch.current = null;
  }
  function onTouchEnd(e) {
    const t = touch.current;
    touch.current = null;
    if (!t || zoom.s > 1) return;
    const dx = e.changedTouches[0].clientX - t.x;
    const dy = e.changedTouches[0].clientY - t.y;
    if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5) go(dx < 0 ? 1 : -1);
    else if (dy > 120 && Math.abs(dy) > Math.abs(dx) * 1.5) onClose();
  }

  function toggleZoom(e) {
    if (item.kind !== 'photo') return;
    if (zoom.s > 1) return setZoom({ s: 1, x: 0, y: 0 });
    const r = e.currentTarget.getBoundingClientRect();
    const cx = e.clientX - r.left - r.width / 2;
    const cy = e.clientY - r.top - r.height / 2;
    setZoom({ s: 2.5, x: -cx * 1.5, y: -cy * 1.5 });
  }
  function onWheel(e) {
    if (item.kind !== 'photo') return;
    setZoom((z) => {
      const s = Math.min(5, Math.max(1, z.s * (e.deltaY < 0 ? 1.15 : 1 / 1.15)));
      return s === 1 ? { s: 1, x: 0, y: 0 } : { ...z, s };
    });
  }
  function onPointerDown(e) {
    if (zoom.s <= 1) return;
    drag.current = { x: e.clientX, y: e.clientY, zx: zoom.x, zy: zoom.y };
    e.currentTarget.setPointerCapture(e.pointerId);
  }
  function onPointerMove(e) {
    const d = drag.current;
    if (!d) return;
    setZoom((z) => ({ ...z, x: d.zx + (e.clientX - d.x), y: d.zy + (e.clientY - d.y) }));
  }

  async function del() {
    if (!confirm('Delete this item? The original moves to the owner\'s Drive trash.')) return;
    try {
      await api.del(`/api/media/${item.id}`);
      toast('Deleted');
      onDeleted();
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  const d = detail.data;
  return (
    <div className="viewer" role="dialog" aria-modal="true" aria-label="Photo viewer">
      <div className="viewer-top">
        <button className="iconbtn light" onClick={onClose} aria-label="Close viewer">
          <Icon name="back" />
        </button>
        <span className="viewer-count">
          {(index + 1).toLocaleString()} / {Math.max(total || 0, items.length).toLocaleString()}
        </span>
        <div className="viewer-actions">
          <button className="iconbtn light" onClick={() => onLike(item)} aria-label="Like" aria-pressed={item.liked} title={item.liked ? 'Remove from your liked photos' : 'Like'}>
            <Icon name="heart" className={item.liked ? 'liked' : ''} />
          </button>
          {item.kind === 'photo' && d?.faces?.length > 0 && (
            <button className={`iconbtn light ${showFaces ? 'on' : ''}`} onClick={() => setShowFaces((v) => !v)} aria-label="Show faces" title="Show faces">
              <Icon name="people" />
            </button>
          )}
          <a className="iconbtn light" href={originalUrl(item.id, true)} aria-label="Download original" title="Download original">
            <Icon name="download" />
          </a>
          <button className={`iconbtn light ${info ? 'on' : ''}`} onClick={() => setInfo((v) => !v)} aria-label="Info" title="Info (i)">
            <Icon name="info" />
          </button>
          {onBanner && item.hasThumb && (
            <button className="iconbtn light" onClick={() => onBanner(item.id)} aria-label="Use as trip banner" title="Use as trip banner">
              <Icon name="star" />
            </button>
          )}
          {d?.canDelete && (
            <button className="iconbtn light" onClick={del} aria-label="Delete" title="Delete">
              <Icon name="trash" />
            </button>
          )}
        </div>
      </div>

      <div className={`viewer-body ${info ? 'with-info' : ''}`}>
        <div
          className="viewer-stage"
          onTouchStart={onTouchStart}
          onTouchEnd={onTouchEnd}
          onDoubleClick={toggleZoom}
          onWheel={onWheel}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={() => (drag.current = null)}
          style={{ cursor: zoom.s > 1 ? 'grab' : 'default' }}
        >
          {item.kind === 'video' ? (
            !videoError ? (
              <video
                key={item.id}
                ref={video}
                onLoadedMetadata={(e) => startAt != null && (e.currentTarget.currentTime = startAt / 1000)}
                className="viewer-media"
                src={playUrl(item.id)}
                autoPlay
                poster={item.hasThumb ? thumbUrl(item.id, 1600) : undefined}
                controls
                playsInline
                preload="auto"
                onError={() => setVideoError(true)}
              />
            ) : (
              <div className="viewer-novideo">
                {item.hasThumb && <img src={thumbUrl(item.id, 1600)} alt="" />}
                <div>
                  <p>This video can't play in the browser.</p>
                  <a className="btn btn-primary" href={originalUrl(item.id, true)}>
                    <Icon name="download" size={18} /> Download to watch
                  </a>
                </div>
              </div>
            )
          ) : item.hasThumb ? (
            <div className="viewer-imgwrap" style={{ transform: `translate(${zoom.x}px, ${zoom.y}px) scale(${zoom.s})` }}>
              <img key={item.id} className="viewer-media" src={thumbUrl(item.id, 1600)} alt={d?.originalName || ''} draggable="false" />
              {showFaces &&
                d?.faces?.map((f) => (
                  <Link
                    key={f.id}
                    to={f.personId ? `/t/${tripId}/people/${f.personId}` : '#'}
                    className="facebox"
                    replace // takes the photo's place in history, so back returns to the gallery
                    style={{ left: `${f.x * 100}%`, top: `${f.y * 100}%`, width: `${f.w * 100}%`, height: `${f.h * 100}%` }}
                  >
                    <span>{f.personName || 'Unnamed'}</span>
                  </Link>
                ))}
            </div>
          ) : (
            <div className="viewer-novideo">
              <Spinner />
              <p>Preparing preview…</p>
            </div>
          )}
          {index > 0 && (
            <button className="viewer-nav prev" onClick={() => go(-1)} aria-label="Previous">
              <Icon name="left" size={28} />
            </button>
          )}
          {index < items.length - 1 && (
            <button className="viewer-nav next" onClick={() => go(1)} aria-label="Next">
              <Icon name="right" size={28} />
            </button>
          )}
        </div>

        {info && (
          <aside className="viewer-info">
            {!d ? (
              <Spinner />
            ) : (
              <dl>
                <dt>Taken</dt>
                <dd>{dateTime(d.takenAt)}</dd>
                <dt>Uploaded by</dt>
                <dd className="row-inline">
                  <Avatar user={d.uploader} size={22} /> {d.uploader?.name}
                </dd>
                <dt>File</dt>
                <dd className="break">{d.originalName}</dd>
                <dd className="muted">
                  {bytes(d.size)}
                  {d.width ? ` · ${d.width} × ${d.height}` : ''}
                  {d.duration ? ` · ${duration(d.duration)}` : ''}
                </dd>
                {d.camera && (
                  <>
                    <dt>Camera</dt>
                    <dd>{d.camera}</dd>
                  </>
                )}
                {d.lat != null && (
                  <>
                    <dt>Location</dt>
                    <dd>
                      <a href={`https://www.google.com/maps?q=${d.lat},${d.lng}`} target="_blank" rel="noopener noreferrer">
                        {d.lat.toFixed(4)}, {d.lng.toFixed(4)}
                      </a>
                    </dd>
                  </>
                )}
                {d.faces?.length > 0 && (
                  <>
                    <dt>People</dt>
                    <dd className="chips">
                      {d.faces.map((f) =>
                        f.startMs != null ? (
                          <button key={f.id} type="button" className="chip" onClick={() => seek(f.startMs)} title="Jump to this moment">
                            {f.personName || 'Unnamed'} · {duration(f.startMs / 1000)}
                          </button>
                        ) : f.personId ? (
                          <Link key={f.id} className="chip" to={`/t/${tripId}/people/${f.personId}`} replace>
                            {f.personName || 'Unnamed'}
                          </Link>
                        ) : null,
                      )}
                    </dd>
                  </>
                )}
                <dt>Integrity</dt>
                <dd className="muted mono" title="SHA-256 of the original">
                  {d.sha256.slice(0, 16)}…
                </dd>
              </dl>
            )}
          </aside>
        )}
      </div>
    </div>
  );
}

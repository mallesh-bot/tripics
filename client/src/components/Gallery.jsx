import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { useLocation } from 'react-router-dom';
import { Virtuoso } from 'react-virtuoso';
import { api, downloadZip, thumbUrl } from '../api.js';
import { dayTitle, duration, plural } from '../lib/format.js';
import { Empty, Icon, Spinner, useBackToClose, useToast } from './ui.jsx';
import Viewer from './Viewer.jsx';

const GAP = 8;
/** Where each visited page's photos were scrolled to, so going back lands on the same row. */
export const savedScroll = new Map(); // history entry -> Virtuoso state
const shape = (it) => Math.min(2.4, Math.max(0.56, it.width && it.height ? it.width / it.height : 1));

function useWidth(ref) {
  const [w, setW] = useState(0);
  useLayoutEffect(() => {
    if (!ref.current) return;
    const ro = new ResizeObserver(([e]) => setW(Math.floor(e.contentRect.width)));
    ro.observe(ref.current);
    setW(ref.current.clientWidth);
    return () => ro.disconnect();
  }, [ref]);
  return w;
}

function Tile({ item, width, height, selected, selectMode, onClick, onLongPress }) {
  const [loaded, setLoaded] = useState(false);
  const [broken, setBroken] = useState(false);
  const [tries, setTries] = useState(0);
  const timer = useRef();
  const again = useRef();
  useEffect(() => () => clearTimeout(again.current), []);
  const pending = item.status === 'processing' || !item.hasThumb;
  return (
    <button
      className={`tile ${selected ? 'selected' : ''} ${selectMode ? 'selecting' : ''}`}
      style={{ width, height }}
      data-id={item.id}
      onClick={onClick}
      onContextMenu={(e) => {
        if (!selectMode) {
          e.preventDefault();
          onLongPress();
        }
      }}
      onTouchStart={() => (timer.current = setTimeout(onLongPress, 450))}
      onTouchEnd={() => clearTimeout(timer.current)}
      onTouchMove={() => clearTimeout(timer.current)}
      aria-label={`${item.kind} ${item.takenAt || ''}${item.liked ? ', liked' : ''}`}
      aria-pressed={selectMode ? selected : undefined}
    >
      {pending || broken ? (
        <span className="tile-placeholder">
          {item.status === 'processing' ? <Spinner size={18} /> : <Icon name={item.kind === 'video' ? 'video' : 'photos'} size={26} />}
        </span>
      ) : (
        <img
          key={tries}
          src={thumbUrl(item.id)}
          alt=""
          loading="lazy"
          decoding="async"
          className={loaded ? 'loaded' : ''}
          onLoad={() => setLoaded(true)}
          onError={() => (tries < 3 ? (again.current = setTimeout(() => setTries(tries + 1), 3000 * 2 ** tries)) : setBroken(true))}
          draggable="false"
        />
      )}
      {item.kind === 'video' && (
        <span className="tile-badge">
          <Icon name="play" size={11} /> {duration(item.duration)}
        </span>
      )}
      {item.liked && <Icon name="heart" size={18} className="liked tile-liked" />}
      {selectMode && (
        <span className="tile-check" aria-hidden="true">
          {selected && <Icon name="check" size={14} strokeWidth={3} />}
        </span>
      )}
    </button>
  );
}

export default function Gallery({ tripId, role, userId, filters = {}, emptyTitle = 'No photos yet', emptyBody, archived }) {
  const qc = useQueryClient();
  const toast = useToast();
  const wrap = useRef();
  const width = useWidth(wrap);
  const [selectMode, setSelectMode] = useState(false);
  const [selected, setSelected] = useState(() => new Set());
  const [viewerIndex, setViewerIndex] = useState(null);
  const list = useRef();
  const { key: page } = useLocation();
  const restore = useRef(savedScroll.get(page));
  useBackToClose(() => setSelectMode(false), selectMode);
  useLayoutEffect(() => () => list.current?.getState((s) => savedScroll.set(page, s)), [page]);
  useEffect(() => setViewerIndex(null), [page]); // a link inside the viewer led to another page

  const clean = Object.fromEntries(Object.entries(filters).filter(([, v]) => v));
  const qs = new URLSearchParams(clean).toString();
  const { day: _day, ...noDay } = clean;

  const mediaQ = useInfiniteQuery({
    queryKey: ['media', tripId, clean],
    queryFn: ({ pageParam }) => api.get(`/api/trips/${tripId}/media?${qs}&limit=300${pageParam ? `&cursor=${pageParam}` : ''}`),
    initialPageParam: null,
    getNextPageParam: (last) => last.nextCursor,
    refetchInterval: (q) => (q.state.data?.pages.some((p) => p.items.some((i) => i.status === 'processing')) ? 3000 : false),
  });
  const daysQ = useQuery({
    queryKey: ['days', tripId, noDay],
    queryFn: () => api.get(`/api/trips/${tripId}/days?${new URLSearchParams(noDay)}`),
  });
  const dayCounts = useMemo(() => Object.fromEntries((daysQ.data?.days || []).map((d) => [d.day, d.n])), [daysQ.data]);

  const items = useMemo(() => mediaQ.data?.pages.flatMap((p) => p.items) || [], [mediaQ.data]);
  const total = clean.day ? dayCounts[clean.day] : daysQ.data?.total;
  const indexOf = useMemo(() => new Map(items.map((it, i) => [it.id, i])), [items]);

  const rows = useMemo(() => {
    const out = [];
    if (!width) return out;
    const target = width < 600 ? 150 : 250;
    const push = (list, full) => {
      const free = width - GAP * (list.length - 1);
      const fit = free / list.reduce((s, it) => s + shape(it), 0);
      const height = Math.floor(full ? fit : Math.min(fit, target));
      out.push({ type: 'row', key: `r-${list[0].id}`, height, items: list });
    };
    let day = null;
    let row = [];
    // Photos keep their own shape; each row is filled to the full width, at whichever height is nearer the target.
    for (const it of items) {
      if (it.day !== day) {
        if (row.length) push(row, false);
        row = [];
        day = it.day;
        out.push({ type: 'header', key: `h-${day}`, day });
      }
      const fitWith = (list) => (width - GAP * (list.length - 1)) / list.reduce((s, x) => s + shape(x), 0);
      if (row.length && fitWith([...row, it]) < target) {
        if (fitWith(row) - target < target - fitWith([...row, it])) {
          push(row, true);
          row = [it];
        } else {
          push([...row, it], true);
          row = [];
        }
      } else row.push(it);
    }
    if (row.length) push(row, false);
    return out;
  }, [items, width]);

  useEffect(() => {
    if (!selectMode) setSelected(new Set());
  }, [selectMode]);

  const toggle = useCallback((id) => {
    setSelected((s) => {
      const n = new Set(s);
      n.has(id) ? n.delete(id) : n.add(id);
      return n;
    });
  }, []);

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['media', tripId] });
    qc.invalidateQueries({ queryKey: ['days', tripId] });
    qc.invalidateQueries({ queryKey: ['trip', tripId] });
    qc.invalidateQueries({ queryKey: ['people', tripId] });
  };

  const selectedItems = items.filter((i) => selected.has(i.id));
  const canDeleteSel = !archived && selectedItems.length > 0 && (role === 'admin' || (role === 'editor' && selectedItems.every((i) => i.uploaderId === userId)));

  async function deleteSelected() {
    if (!confirm(`Delete ${plural(selectedItems.length, 'item')}? Originals move to the owner's Drive trash.`)) return;
    const r = await api.post(`/api/trips/${tripId}/media/delete`, { ids: [...selected] });
    toast(`Deleted ${plural(r.deleted, 'item')}${r.skipped ? ` (${r.skipped} not yours)` : ''}`);
    setSelectMode(false);
    refresh();
  }

  async function setCover(id) {
    try {
      await api.patch(`/api/trips/${tripId}`, { coverMediaId: id });
      toast('Banner changed');
      setSelectMode(false);
      qc.invalidateQueries({ queryKey: ['trips'] });
      qc.invalidateQueries({ queryKey: ['trip', tripId] });
    } catch (e) {
      toast(e.message, 'error');
    }
  }

  const refreshLiked = (refetchType) => {
    for (const key of ['media', 'days']) qc.invalidateQueries({ queryKey: [key, tripId], predicate: (x) => x.queryKey[2]?.liked, refetchType });
  };
  async function toggleLike({ id, liked }) {
    const mark = (v) =>
      qc.setQueriesData({ queryKey: ['media', tripId] }, (d) => d && { ...d, pages: d.pages.map((p) => ({ ...p, items: p.items.map((i) => (i.id === id ? { ...i, liked: v } : i)) })) });
    mark(!liked);
    try {
      await api(`/api/media/${id}/like`, { method: liked ? 'DELETE' : 'POST' });
      refreshLiked('none'); // an unliked photo stays in the open viewer until it is closed
    } catch (e) {
      mark(liked);
      toast(e.message, 'error');
    }
  }

  if (mediaQ.isLoading) {
    return (
      <div className="gallery-loading" ref={wrap}>
        {Array.from({ length: 12 }, (_, i) => (
          <div key={i} className="skeleton" />
        ))}
      </div>
    );
  }
  if (mediaQ.error && !items.length)
    return (
      <div className="stack" ref={wrap}>
        <p className="error-text">{mediaQ.error.message}</p>
        <button className="btn" style={{ justifySelf: 'start' }} onClick={() => mediaQ.refetch()}>
          Try again
        </button>
      </div>
    );
  if (!items.length) {
    return (
      <div ref={wrap}>
        <Empty title={emptyTitle}>{emptyBody}</Empty>
      </div>
    );
  }

  return (
    <div className="gallery" ref={wrap}>
      <div className="gallery-tools">
        <span />
        <button className={`btn btn-sm ${selectMode ? 'btn-primary' : 'btn-ghost'}`} onClick={() => setSelectMode((s) => !s)}>
          <Icon name="select" size={16} /> {selectMode ? 'Done' : 'Select'}
        </button>
      </div>
      {width > 0 && (
        <Virtuoso
          ref={list}
          restoreStateFrom={restore.current}
          useWindowScroll
          data={rows}
          increaseViewportBy={{ top: 600, bottom: 1200 }}
          computeItemKey={(_, r) => r.key}
          endReached={() => mediaQ.hasNextPage && !mediaQ.isFetchingNextPage && mediaQ.fetchNextPage()}
          itemContent={(_, r) =>
            r.type === 'header' ? (
              <div className="day-head">
                <div>
                  <h2>{dayTitle(r.day)}</h2>
                  {dayCounts[r.day] != null && <span className="muted small">{plural(dayCounts[r.day], 'item')}</span>}
                </div>
                {selectMode ? (
                  <button
                    className="btn btn-xs btn-ghost"
                    onClick={() => {
                      const dayIds = items.filter((i) => i.day === r.day).map((i) => i.id);
                      setSelected((s) => {
                        const all = dayIds.every((id) => s.has(id));
                        const n = new Set(s);
                        dayIds.forEach((id) => (all ? n.delete(id) : n.add(id)));
                        return n;
                      });
                    }}
                  >
                    Select day
                  </button>
                ) : (
                  <button className="btn btn-xs btn-ghost" onClick={() => downloadZip(tripId, { ...noDay, day: r.day })} title="Download this day as a zip">
                    <Icon name="download" size={15} /> Download day
                  </button>
                )}
              </div>
            ) : (
              <div className="grid-row" style={{ gap: GAP, marginBottom: GAP }}>
                {r.items.map((it) => (
                  <Tile
                    key={it.id}
                    item={it}
                    width={Math.floor(shape(it) * r.height)}
                    height={r.height}
                    selected={selected.has(it.id)}
                    selectMode={selectMode}
                    onClick={() => (selectMode ? toggle(it.id) : setViewerIndex(indexOf.get(it.id)))}
                    onLongPress={() => {
                      setSelectMode(true);
                      setSelected(new Set([it.id]));
                    }}
                  />
                ))}
              </div>
            )
          }
          components={{
            Footer: () =>
              mediaQ.isFetchingNextPage ? (
                <div className="center pad">
                  <Spinner size={20} />
                </div>
              ) : mediaQ.isFetchNextPageError ? (
                <div className="center pad">
                  <button className="btn" onClick={() => mediaQ.fetchNextPage()}>
                    Load more photos
                  </button>
                </div>
              ) : (
                <div style={{ height: 96 }} />
              ),
          }}
        />
      )}

      {selectMode && (
        <div className="selbar">
          <span>{selected.size ? `${selected.size} selected` : 'Tap to select'}</span>
          <div className="selbar-actions">
            <button className="btn btn-sm" disabled={!selected.size} onClick={() => downloadZip(tripId, { ids: [...selected] })}>
              <Icon name="download" size={16} /> Download
            </button>
            {role === 'admin' && selected.size === 1 && !archived && (
              <button className="btn btn-sm" onClick={() => setCover([...selected][0])}>
                <Icon name="star" size={16} /> Banner
              </button>
            )}
            {canDeleteSel && (
              <button className="btn btn-sm btn-danger" onClick={deleteSelected}>
                <Icon name="trash" size={16} /> Delete
              </button>
            )}
          </div>
        </div>
      )}

      {viewerIndex != null && items[viewerIndex] && (
        <Viewer
          items={items}
          index={viewerIndex}
          onIndex={(i) => {
            setViewerIndex(i);
            if (i > items.length - 10 && mediaQ.hasNextPage) mediaQ.fetchNextPage();
          }}
          onClose={() => {
            setViewerIndex(null);
            if (clean.liked) refreshLiked('active');
          }}
          onLike={toggleLike}
          onDeleted={() => {
            refresh();
            if (items.length <= 1) setViewerIndex(null);
            else if (viewerIndex >= items.length - 1) setViewerIndex(viewerIndex - 1);
          }}
          tripId={tripId}
          total={total}
          onBanner={role === 'admin' && !archived ? setCover : undefined}
        />
      )}
    </div>
  );
}

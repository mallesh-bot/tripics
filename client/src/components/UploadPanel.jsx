import { useState, useSyncExternalStore } from 'react';
import { uploader } from '../lib/uploader.js';
import { bytes, plural, speed } from '../lib/format.js';
import { Icon } from './ui.jsx';

const LABEL = {
  queued: 'Waiting',
  hashing: 'Checking',
  uploading: 'Uploading',
  finishing: 'Finishing',
  done: 'Uploaded',
  duplicate: 'Already in trip',
  failed: 'Failed',
  canceled: 'Canceled',
};

export default function UploadPanel() {
  const items = useSyncExternalStore(uploader.subscribe, uploader.getSnapshot);
  const [open, setOpen] = useState(true);
  if (!items.length) return null;

  const active = items.filter((i) => ['queued', 'hashing', 'uploading', 'finishing'].includes(i.status));
  const failed = items.filter((i) => i.status === 'failed');
  const done = items.filter((i) => i.status === 'done').length;
  const dups = items.filter((i) => i.status === 'duplicate');
  // Progress covers the whole batch, so finished files count too.
  const finished = items.filter((i) => ['done', 'duplicate'].includes(i.status));
  const total = active.length + finished.length;
  const totalBytes = [...active, ...finished].reduce((s, i) => s + i.size, 0);
  const sentBytes = finished.reduce((s, i) => s + i.size, 0) + active.reduce((s, i) => s + (i.status === 'uploading' || i.status === 'finishing' ? i.sent : 0), 0);
  const totalSpeed = active.reduce((s, i) => s + (i.status === 'uploading' ? i.speed || 0 : 0), 0);
  const pct = totalBytes ? Math.floor((sentBytes / totalBytes) * 100) : 100;

  let summary;
  if (active.length) summary = `${finished.length.toLocaleString()} of ${plural(total, 'file')} done · ${pct}%`;
  else if (failed.length) summary = `${failed.length} failed`;
  else summary = `${done} uploaded${dups.length ? `, ${dups.length} already in trip` : ''}`;

  return (
    <section className={`uploads ${open ? 'open' : ''}`} aria-label="Uploads">
      <button className="uploads-head" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <Icon name={active.length ? 'upload' : failed.length ? 'alert' : 'check'} />
        <span className="uploads-summary">
          {summary}
          {active.length > 0 && totalSpeed > 0 && <small> · {speed(totalSpeed)}</small>}
        </span>
        <Icon name={open ? 'x' : 'left'} size={16} className={open ? '' : 'rot-90'} />
      </button>
      {active.length > 0 && (
        <div className="uploads-bar">
          <div style={{ width: `${pct}%` }} />
        </div>
      )}
      {open && (
        <>
          {active.length > 0 && <p className="uploads-hint">Keep this tab open. Uploads resume automatically if your connection drops.</p>}
          {dups.length > 0 && (
            <div className="uploads-ask" role="status">
              <p>{plural(dups.length, 'file is', 'files are')} already in this trip. Upload again?</p>
              <button className="btn btn-sm" onClick={uploader.skipDuplicates}>
                {dups.length > 1 ? 'Skip all' : 'Skip'}
              </button>
              <button className="btn btn-sm btn-ghost" onClick={() => uploader.uploadAgain(dups.map((i) => i.id))}>
                {dups.length > 1 ? 'Upload all again' : 'Upload again'}
              </button>
            </div>
          )}
          <ul className="uploads-list">
            {items.map((i) => (
              <li key={i.id} className={`up up-${i.status}`}>
                <Icon name={i.kind === 'video' ? 'video' : 'photos'} size={18} />
                <div className="up-main">
                  <div className="up-name" title={i.name}>{i.name}</div>
                  <div className="up-meta">
                    {LABEL[i.status]}
                    {i.status === 'hashing' && ` ${Math.round(i.progress * 100)}%`}
                    {i.status === 'uploading' && ` ${bytes(i.sent)} of ${bytes(i.size)}${i.speed ? ` · ${speed(i.speed)}` : ''}`}
                    {['queued', 'done', 'duplicate', 'canceled'].includes(i.status) && ` · ${bytes(i.size)}`}
                    {i.error && <span className="up-err"> · {i.error}</span>}
                  </div>
                  {['hashing', 'uploading'].includes(i.status) && (
                    <div className={`up-bar ${i.status === 'hashing' ? 'hashing' : ''}`}>
                      <div style={{ width: `${Math.round(i.progress * 100)}%` }} />
                    </div>
                  )}
                </div>
                {['failed', 'canceled'].includes(i.status) && (
                  <>
                    <button className="iconbtn" onClick={() => uploader.retry(i.id)} title="Retry" aria-label={`Retry ${i.name}`}>
                      <Icon name="refresh" size={18} />
                    </button>
                    <button className="iconbtn" onClick={() => uploader.dismiss(i.id)} title="Remove from this list" aria-label={`Remove ${i.name} from this list`}>
                      <Icon name="x" size={18} />
                    </button>
                  </>
                )}
                {i.status === 'duplicate' && dups.length > 1 && (
                  <button className="btn btn-sm btn-ghost" onClick={() => uploader.uploadAgain([i.id])} aria-label={`Upload ${i.name} again`}>
                    Upload again
                  </button>
                )}
                {['queued', 'hashing', 'uploading'].includes(i.status) && (
                  <button className="iconbtn" onClick={() => uploader.cancel(i.id)} title="Cancel" aria-label={`Cancel ${i.name}`}>
                    <Icon name="x" size={18} />
                  </button>
                )}
              </li>
            ))}
          </ul>
          <div className="uploads-foot">
            {failed.length > 1 && (
              <button className="btn btn-sm" onClick={uploader.retryAllFailed}>
                Retry all failed
              </button>
            )}
            {items.some((i) => ['done', 'duplicate', 'canceled'].includes(i.status)) && (
              <button className="btn btn-sm btn-ghost" onClick={uploader.clearFinished}>
                Clear finished
              </button>
            )}
          </div>
        </>
      )}
    </section>
  );
}

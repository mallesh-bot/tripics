import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api } from '../api.js';
import { Spinner, useMediaQuery } from '../components/ui.jsx';
import { JOURNEY, startDoor } from '../landing/door.js';
import { dotScreens, startDots } from '../landing/dots.js';

export function GoogleButton({ returnTo = '/' }) {
  return (
    <a className="btn btn-google" href={`/auth/google?returnTo=${encodeURIComponent(returnTo)}`}>
      <svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true">
        <path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z" />
        <path fill="#FF3D00" d="m6.3 14.7 6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z" />
        <path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2c-2 1.5-4.5 2.4-7.2 2.4-5.2 0-9.6-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z" />
        <path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z" />
      </svg>
      Continue with Google
    </a>
  );
}

export function DevLogin({ returnTo = '/' }) {
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [err, setErr] = useState('');
  async function submit(e) {
    e.preventDefault();
    try {
      await api.post('/auth/dev', { email, name });
      window.location.href = returnTo;
    } catch (e2) {
      setErr(e2.message);
    }
  }
  return (
    <form className="devlogin" onSubmit={submit}>
      <p className="muted small">Dev mode: sign in with any email. The owner email from your .env gets owner powers.</p>
      <input className="input" type="email" placeholder="you@example.com" value={email} onChange={(e) => setEmail(e.target.value)} required aria-label="Email" />
      <input className="input" placeholder="Your name" value={name} onChange={(e) => setName(e.target.value)} aria-label="Name" />
      {err && <p className="error-text">{err}</p>}
      <button className="btn btn-primary" type="submit">
        Continue
      </button>
    </form>
  );
}

export function SignIn({ returnTo }) {
  const cfg = useQuery({ queryKey: ['config'], queryFn: () => api.get('/api/config') });
  if (cfg.isLoading) return <Spinner />;
  return (
    <div className="stack">
      {cfg.data?.googleSignIn && <GoogleButton returnTo={returnTo} />}
      {cfg.data?.devMode && <DevLogin returnTo={returnTo} />}
    </div>
  );
}

/** The meadow as a still picture: for invites, reduced motion, and devices that cannot draw the living one. */
export function Landing({ title, children }) {
  return (
    <div className="landing">
      <LandingTop />
      <main className="landing-main">
        <h1>{title}</h1>
        {children}
      </main>
    </div>
  );
}

function LandingTop({ children }) {
  return (
    <header className="landing-top">
      <span className="landing-logo">tripics</span>
      <span className="landing-links">
        <Link to="/privacy">Privacy</Link>
        {children}
      </span>
    </header>
  );
}

const STORY = [
  { scene: 'text:How to/use it', kind: 'words', title: 'How to use it', body: <p>Four steps, from the trip to the album.</p> },
  { scene: 'door', title: 'Sign in', body: <p>Use your Google account. There is nothing to install and no new password to remember.</p> },
  { scene: 'plane', title: 'Start a trip', body: <p>Connect your Google Drive, name the trip, and send your friends the invite link.</p> },
  { scene: 'photos', title: 'Everyone adds theirs', body: <p>Add photos and videos from a phone or a computer. If the connection drops, the upload carries on from where it stopped.</p> },
  { scene: 'face', title: 'Find yourself, keep them all', body: <p>Look through the trip by person or by day, then download the originals.</p> },
  {
    scene: 'album',
    title: 'One private album for the whole trip.',
    body: <p>After a trip, the photos end up scattered across everyone's phones. Tripics puts them back together: one album, everyone adds theirs, and everyone can keep them all.</p>,
  },
  {
    scene: 'lock',
    title: 'Yours, and only yours.',
    body: (
      <ul>
        <li>
          <strong>Full quality.</strong> Photos and videos stay exactly as they were taken.
        </li>
        <li>
          <strong>Finds your face.</strong> Trips can group photos by who is in them.
        </li>
        <li>
          <strong>Only your friends.</strong> People join with an invite link, and the originals stay in the trip owner's own Google Drive.
        </li>
      </ul>
    ),
  },
];

/** How to use it, then About: told by dots that rearrange as you scroll, or as plain text when they cannot. */
function Story({ calm }) {
  const root = useRef();
  const [still, setStill] = useState(calm);
  useEffect(() => (still ? undefined : startDots(root.current, { onFail: () => setStill(true) })), [still]);
  return (
    <>
      <div className={`story ${still ? 'still' : ''}`} ref={root} style={{ '--screens': dotScreens(STORY.length) }}>
        <div className="story-stage" data-dots="stage">
          {!still && <div className="story-dawn" data-dots="dawn" />}
          {!still && <canvas aria-hidden="true" />}
          {STORY.map(({ scene, kind, title, body }) => (
            <section key={scene} data-scene={scene} className={kind || ''}>
              <h2>{title}</h2>
              {body}
            </section>
          ))}
        </div>
      </div>
      <footer className="landing-footer">
        <span className="landing-logo">tripics</span>
        <Link to="/privacy">Privacy</Link>
        <span>Made by Mallesh</span>
      </footer>
    </>
  );
}

const CAPTIONS = ['The hills.', 'The sea.', 'The city.', 'The night drive.'];

/** The front page: a door in a meadow that flies up, opens once, and leads through to sign-in as you scroll. */
function DoorPage({ tall, error, returnTo, onFail }) {
  const root = useRef();
  const [ready, setReady] = useState(false);
  useEffect(() => startDoor(root.current, { tall, onReady: () => setReady(true), onFail }), [tall, onFail]);
  const toSignIn = () => window.scrollTo(0, root.current.offsetTop + JOURNEY * root.current.firstElementChild.clientHeight);
  useEffect(() => {
    if (error) toSignIn();
  }, [error]);
  return (
    <>
      <div className={`journey ${ready ? 'ready' : ''}`} ref={root} style={{ '--screens': JOURNEY + 1 }}>
        <div className="journey-stage" data-door="stage">
          <canvas data-door="back" aria-hidden="true" />
          <canvas data-door="lake" aria-hidden="true" />
          <div className="door-shade" data-door="shade" />
          <div className="door" data-door="door" aria-hidden="true">
            <div className="door-view" data-door="pic">
              {[0, 1, 2, 3, 4].map((i) => (
                <img key={i} alt="" />
              ))}
            </div>
            <canvas data-door="leaf" />
          </div>
          <canvas className="door-front" data-door="front" aria-hidden="true" />
          <canvas className="door-air" data-door="air" aria-hidden="true" />
          <div className="door-camp" data-door="camp" aria-hidden="true">
            <img alt="" />
          </div>
          <LandingTop>
            <button type="button" className="landing-signin" onClick={toSignIn}>
              Sign in
            </button>
          </LandingTop>
          <div className="door-copy" data-door="copy">
            <h1>Go touch some grass.</h1>
            <p>Then put everyone's photos from the trip in one private album.</p>
          </div>
          <p className="door-hint" data-door="hint">
            Scroll to open the door
          </p>
          {CAPTIONS.map((c) => (
            <p key={c} className="door-caption" data-door="caption">
              {c}
            </p>
          ))}
          <main className="door-end" data-door="end">
            <h2>Every trip, behind one door.</h2>
            <p>Sign in to see your trips and add your photos.</p>
            {error && <p className="landing-error" role="alert">{error}</p>}
            <SignIn returnTo={returnTo} />
            <p className="landing-fine">Every album is invite only. Signing in shares just your name, email and profile photo.</p>
          </main>
        </div>
      </div>
      <Story />
    </>
  );
}

export default function Login() {
  const [params] = useSearchParams();
  const returnTo = params.get('returnTo') || '/';
  const error = params.get('error');
  const tall = useMediaQuery('(max-aspect-ratio: 4/5)');
  const calm = useMediaQuery('(prefers-reduced-motion: reduce)');
  const [failed, setFailed] = useState(false);
  const onFail = useCallback(() => setFailed(true), []);
  if (!calm && !failed) return <DoorPage key={tall} tall={tall} error={error} returnTo={returnTo} onFail={onFail} />;
  return (
    <>
      <Landing title="Go touch some grass.">
        <p>Then put everyone's photos from the trip in one private album.</p>
        {error && <p className="landing-error" role="alert">{error}</p>}
        <SignIn returnTo={returnTo} />
        <p className="landing-fine">Every album is invite only. Signing in shares just your name, email and profile photo.</p>
      </Landing>
      <Story calm={calm} />
    </>
  );
}

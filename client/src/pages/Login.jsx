import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api } from '../api.js';
import { Spinner, useMediaQuery } from '../components/ui.jsx';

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

/** Full-screen living meadow. Phones held upright get their own crop; reduced motion gets the still. */
export function Landing({ title, children }) {
  const clip = `/landing/meadow${useMediaQuery('(orientation: portrait)') ? '-tall' : ''}`;
  const still = useMediaQuery('(prefers-reduced-motion: reduce)');
  const video = useRef();
  useEffect(() => {
    video.current?.play().catch(() => {}); // low-power mode can refuse; the poster stays
  }, [clip, still]);
  return (
    <div className="landing" style={{ backgroundImage: `url(${clip}.jpg)` }}>
      {!still && <video key={clip} ref={video} className="landing-video" src={`${clip}.mp4`} poster={`${clip}.jpg`} autoPlay muted loop playsInline aria-hidden="true" tabIndex={-1} />}
      <header className="landing-top">
        <span className="landing-logo">tripics</span>
        <Link to="/privacy">Privacy</Link>
      </header>
      <main className="landing-main">
        <h1>{title}</h1>
        {children}
      </main>
    </div>
  );
}

export default function Login() {
  const [params] = useSearchParams();
  const returnTo = params.get('returnTo') || '/';
  const error = params.get('error');
  return (
    <Landing title="Go touch some grass.">
      <p>One private album per trip. Everyone adds their photos and videos, and everyone keeps the originals.</p>
      {error && <p className="landing-error" role="alert">{error}</p>}
      <SignIn returnTo={returnTo} />
      <p className="landing-fine">Invite only. We only read your name, email and profile photo.</p>
    </Landing>
  );
}

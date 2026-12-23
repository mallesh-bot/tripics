import { useEffect, useRef, useState } from 'react';
import { api, faceUrl, thumbUrl } from '../api.js';
import { cards3d } from './cards3d.js';

// Seven album openings that take turns. Each one is a pose function: where print i is at time u (0..1);
// 'turn' and 'tunnel' have no pose here because they use 3D cards instead (cards3d.js).
// They all finish the same way, with every photo flying into its real tile in the gallery below.
const SHOW = 2100;
const LAND = 1000;
const TAU = Math.PI * 2;
const clamp = (x) => Math.min(1, Math.max(0, x));
const out = (x) => 1 - (1 - clamp(x)) ** 4;
const inOut = (x) => ((x = clamp(x)) < 0.5 ? 8 * x ** 4 : 1 - (-2 * x + 2) ** 4 / 2);
const back = (x) => 1 + 2.2 * (clamp(x) - 1) ** 3 + 1.2 * (clamp(x) - 1) ** 2;
const mix = (a, b, k) => a + (b - a) * k;
const rand = (i, s = 1) => {
  const x = Math.sin(i * 127.1 + s * 311.7) * 43758.5453;
  return x - Math.floor(x);
};

/** A fixed shuffle of 0..n-1: step round by something that shares no factor with n. */
const gcd = (a, b) => (b ? gcd(b, a % b) : a);
const spread = (i, n) => {
  let step = Math.max(1, Math.round(n * 0.62));
  while (gcd(step, n) !== 1) step++;
  return (i * step) % n;
};

const VARIANTS = [
  {
    name: 'ball',
    count: 120,
    repeat: true, // small albums reuse photos to fill the ball
    burst: 0.5,
    pose(i, n, u, { W, H, S }) {
      const y = 1 - (2 * (i + 0.5)) / n;
      const ring = Math.sqrt(1 - y * y);
      const a = i * 2.39996 + u * 3.4;
      const z0 = Math.sin(a) * ring;
      const [Y, z] = [y * 0.94 - z0 * 0.34, y * 0.34 + z0 * 0.94];
      const gather = mix(3.2, 1, out(u / 0.42 - rand(i) * 0.25)) * (1 - 0.14 * inOut((u - 0.84) / 0.16));
      const R = S * 0.33 * gather * (1 + z * 0.12);
      return { x: W / 2 + Math.cos(a) * ring * R, y: H * 0.45 + Y * R, z, r: (rand(i, 2) - 0.5) * 0.5, s: S * 0.115 * (0.72 + 0.36 * z), a: 0.55 + 0.45 * clamp(z + 1) };
    },
  },
  {
    name: 'scatter',
    count: 48,
    pose(i, n, u, { W, H, S }) {
      const cols = Math.max(3, Math.round(Math.sqrt((n * W) / H)));
      const rows = Math.ceil(n / cols);
      const slot = spread(i, n); // prints that fall one after another land far apart
      const k = clamp((u - (i / n) * 0.62) / 0.26);
      return {
        x: ((slot % cols) + 0.5 + (rand(i) - 0.5) * 0.7) * (W / cols),
        y: mix(-S * 0.5, (Math.floor(slot / cols) + 0.5 + (rand(i, 2) - 0.5) * 0.7) * (H / rows), back(k)),
        z: i,
        r: (rand(i, 3) - 0.5) * mix(2.6, 0.75, out(k)),
        s: Math.max(S * 0.2, Math.min(W / cols, H / rows) * 1.15) * mix(1.5, 1, out(k)),
        a: clamp(k * 5),
      };
    },
  },
  {
    name: 'ring',
    count: 36,
    repeat: true,
    pose(i, n, u, { W, H, S }) {
      const dir = i % 2 ? -1 : 1;
      const open = out(u / 0.45);
      const a = (Math.floor(i / 2) / (n / 2)) * TAU + dir * (u * 2.3 + (1 - open) * 2.5);
      const z = Math.sin(a);
      const rx = Math.min(W * 0.4, S * 0.78) * open * (dir > 0 ? 1 : 0.86);
      const tilt = dir * 0.16;
      const [x, y] = [Math.cos(a) * rx, z * S * 0.13 * open];
      return { x: W / 2 + x * Math.cos(tilt) - y * Math.sin(tilt), y: H * 0.44 + dir * S * 0.12 * open + y + x * Math.sin(tilt), z, r: tilt * 0.6, s: S * 0.17 * (0.78 + 0.34 * z), a: open * (0.6 + 0.4 * clamp(z + 0.8)) };
    },
  },
  {
    name: 'shuffle',
    count: 34,
    pose(i, n, u, { W, H, S }) {
      const c = i - (n - 1) / 2;
      const drop = out(u / 0.24 - (i / n) * 0.5);
      const split = Math.sin(Math.PI * clamp((u - 0.24 - (i / n) * 0.05) / 0.3));
      const fan = inOut((u - 0.56) / 0.36);
      const side = i % 2 ? 1 : -1;
      const a = (c / n) * mix(0.06, Math.min(2.1, 0.9 + W / 900), fan);
      const R = S * 0.95;
      return {
        x: W / 2 + side * split * S * 0.21 + Math.sin(a) * R * fan + (rand(i) - 0.5) * 8 * (1 - fan),
        y: H * 0.45 - i * 0.7 * (1 - fan) + (1 - Math.cos(a)) * R * fan - (1 - drop) * H * 0.7 - split * S * 0.03,
        z: i,
        r: a * fan + side * split * 0.13 + (rand(i, 2) - 0.5) * 0.09 * (1 - fan),
        s: S * 0.27,
        a: clamp(drop * 3),
      };
    },
  },
  {
    name: 'faces',
    count: 60,
    pose(i, n, u, { W, H, S, groups, member }) {
      const g = member[i];
      const k = out(u / 0.5 - rand(i) * 0.2);
      if (!g) return { x: W * rand(i, 4), y: H * rand(i, 5), z: -2, r: (rand(i) - 0.5) * 0.6, s: S * 0.1, a: 0.28 * k };
      const c = groups[g.index];
      const a = (g.at / g.of) * TAU + u * 1.5 * (g.index % 2 ? -1 : 1);
      const R = c.size * mix(4.5, 1.12 + (g.at % 2) * 0.32, k);
      return { x: c.x + Math.cos(a) * R, y: c.y + Math.sin(a) * R, z: Math.sin(a), r: Math.cos(a) * 0.25, s: c.size * 0.72, a: k };
    },
  },
  { name: 'turn', count: 40, show: 3700 },
  { name: 'tunnel', count: 60, show: 3500 },
];

const load = (src) =>
  new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });

/** A white-bordered print with its shadow baked in, plus the bare photo for the landing. */
function makeSprite(img) {
  const N = 224;
  const m = Math.min(img.width, img.height);
  const crop = [(img.width - m) / 2, (img.height - m) / 2, m, m];
  const print = document.createElement('canvas');
  print.width = print.height = N + 40;
  const p = print.getContext('2d');
  p.shadowColor = 'rgb(20 14 8 / 0.4)';
  p.shadowBlur = 14;
  p.shadowOffsetY = 5;
  p.fillStyle = '#fffdf8';
  p.fillRect(20, 20, N, N);
  p.shadowColor = 'transparent';
  p.drawImage(img, ...crop, 30, 30, N - 20, N - 20);
  return { print, img, pad: (N + 40) / N };
}

export default function AlbumIntro({ tripId, name }) {
  const [on, setOn] = useState(() => !window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  const box = useRef();
  const canvas = useRef();
  const sky = useRef();

  useEffect(() => {
    if (!on) return;
    let raf = 0;
    let stopped = false;
    let skipAt = null;
    const skip = () => (skipAt ??= performance.now());
    window.addEventListener('keydown', skip);
    box.current.addEventListener('pointerdown', skip);
    const giveUp = () => !stopped && setOn(false);

    (async () => {
      const [turn, list] = await Promise.all([api.post(`/api/trips/${tripId}/open`), api.get(`/api/trips/${tripId}/media?limit=120`)]);
      const media = list.items.filter((m) => m.hasThumb);
      if (stopped || media.length < 3) return giveUp();
      let v = VARIANTS[turn.turn % VARIANTS.length];
      if (v.name === 'faces' && !turn.people.length) v = VARIANTS[0];

      const unique = media.slice(0, Math.min(v.count, 60));
      const n = v.repeat ? v.count : unique.length;
      const sprites = [];
      let ready = 0;
      const loading = unique.map(async (m, i) => {
        const img = await load(thumbUrl(m.id));
        if (img) sprites[i] = v.pose ? makeSprite(img) : img;
        ready++;
      });
      const faces = v.name === 'faces' ? turn.people.map((p) => ({ ...p, img: null })) : [];
      for (const f of faces) load(faceUrl(f.faceId)).then((img) => (f.img = img));
      // Start with most photos in hand, but never keep a slow phone waiting.
      await Promise.race([Promise.all(loading), new Promise((r) => setTimeout(r, 1500))]);
      if (stopped || ready < 3) return giveUp();

      const cv = canvas.current;
      const g = cv.getContext('2d');
      const W = window.innerWidth;
      const H = window.innerHeight;
      const S = Math.min(W, H);
      const D = Math.min(window.devicePixelRatio || 1, 2);
      cv.width = W * D;
      cv.height = H * D;

      // Faces sit on an oval; each photo circles the first person it shows.
      const per = Math.min(0.17, 0.4 / Math.sqrt(faces.length || 1)) * S;
      const groups = faces.map((f, i) => {
        const a = (i / faces.length) * TAU - Math.PI / 2;
        const spread = faces.length > 1 ? 1 : 0;
        return { x: W / 2 + Math.cos(a) * W * 0.3 * spread, y: H * 0.45 + Math.sin(a) * H * 0.27 * spread, size: per, img: f };
      });
      const member = {};
      const sizes = faces.map(() => 0);
      unique.forEach((m, i) => {
        const having = faces.map((f, k) => k).filter((k) => faces[k].photos.includes(m.id));
        if (!having.length) return;
        const index = having.reduce((a, b) => (sizes[b] < sizes[a] ? b : a)); // even groups
        member[i] = { index, at: sizes[index]++ };
      });
      for (const x of Object.values(member)) x.of = sizes[x.index];
      const ctx = { W, H, S, groups, member };

      const cards = !v.pose && cards3d({ scene: v.name, host: box.current, media: unique, images: sprites, W, H, rand, out, inOut });

      const start = performance.now();
      let land = null; // time the landing began
      let tiles = null;
      let from = null;

      const frame = (now) => {
        if (stopped) return;
        const u = clamp((now - start) / (v.show || SHOW));
        if (land === null && (u >= 1 || skipAt)) {
          land = now;
          from = v.pose && Array.from({ length: n }, (_, i) => v.pose(i, n, u, ctx));
          tiles = new Map([...document.querySelectorAll('.tile[data-id]')].map((t) => [Number(t.dataset.id), t.getBoundingClientRect()]));
          box.current.classList.add('landing-now');
        }
        const L = land === null ? 0 : (now - land) / LAND;
        g.setTransform(D, 0, 0, D, 0, 0);
        g.clearRect(0, 0, W, H);
        sky.current.style.opacity = 1 - inOut((L - 0.3) / 0.6); // clears as the photos reach their tiles

        if (cards) cards(u, L, tiles);
        const poses = [];
        for (let i = 0; !cards && i < n; i++) {
          const sp = sprites[i % unique.length];
          if (!sp) continue;
          let p = from ? from[i] : v.pose(i, n, u, ctx);
          let k = 0;
          if (L > 0) {
            k = inOut(clamp((L - rand(i, 9) * 0.22) / 0.74));
            const rect = i < unique.length && tiles.get(unique[i].id);
            // Photos without a tile on screen drop below the fold, where their tiles really are.
            const to = rect && rect.top < H ? { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, s: rect.width, h: rect.height } : { x: p.x, y: H + S * 0.3, s: p.s, h: p.s };
            const push = Math.sin(Math.PI * Math.min(1, k * 1.15)) * (v.burst || 0.12) * (1 - k);
            p = { ...p, x: mix(p.x, to.x, k) + (p.x - W / 2) * push, y: mix(p.y, to.y, k) + (p.y - H / 2) * push, s: mix(p.s, to.s, k), h: mix(p.s, to.h, k), r: p.r * (1 - k), a: mix(p.a, 1, k) };
          }
          poses.push({ p, k, sp });
        }
        poses.sort((a, b) => a.p.z - b.p.z);
        for (const { p, k, sp } of poses) {
          g.save();
          g.translate(p.x, p.y);
          g.rotate(p.r);
          const [w, h] = [p.s, p.h ?? p.s];
          g.globalAlpha = p.a * (1 - k ** 3);
          g.drawImage(sp.print, (-w * sp.pad) / 2, (-h * sp.pad) / 2, w * sp.pad, h * sp.pad);
          if (k > 0) {
            g.globalAlpha = p.a * k;
            const c = Math.min(sp.img.width / w, sp.img.height / h); // cover-crop, like the tile's own CSS
            g.drawImage(sp.img, (sp.img.width - w * c) / 2, (sp.img.height - h * c) / 2, w * c, h * c, -w / 2, -h / 2, w, h);
          }
          g.restore();
        }
        for (const c of groups) {
          if (!c.img.img) continue;
          const r = (c.size / 2) * 1.25 * back(u / 0.3) * (1 - inOut(L * 2.4));
          if (r <= 1) continue;
          g.save();
          g.globalAlpha = 1;
          g.beginPath();
          g.arc(c.x, c.y, r + 4, 0, TAU);
          g.fillStyle = '#fffdf8';
          g.fill();
          g.beginPath();
          g.arc(c.x, c.y, r, 0, TAU);
          g.clip();
          g.drawImage(c.img.img, c.x - r, c.y - r, r * 2, r * 2);
          g.restore();
        }
        if (L < 1) raf = requestAnimationFrame(frame);
        else setOn(false);
      };
      raf = requestAnimationFrame(frame);
    })().catch(giveUp); // the album itself must always open

    return () => {
      stopped = true;
      cancelAnimationFrame(raf);
      window.removeEventListener('keydown', skip);
    };
  }, [on, tripId]);

  if (!on) return null;
  return (
    <div className="intro" ref={box}>
      <div className="intro-sky" ref={sky} />
      <canvas ref={canvas} aria-hidden="true" />
      <p className="intro-name">{name}</p>
      <p className="intro-skip">Tap to skip</p>
    </div>
  );
}

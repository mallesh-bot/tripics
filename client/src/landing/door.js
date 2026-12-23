// The front door, driven by scroll. The door is a set of rendered frames (flight, then one opening); the view inside
// is laid onto its doorway in perspective; the campfire at the end grows out of the doorway to fill the screen.
import doorway from './doorway.json'; // corners of the doorway in every frame, as fractions of the frame
import { createMeadow } from './meadow.js';

const files = import.meta.glob('../assets/landing/**/*.webp', { eager: true, query: '?url', import: 'default' });
const url = (name) => files[`../assets/landing/${name}.webp`];

const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
const mix = (a, b, k) => a + (b - a) * k;
const part = (u, a, b) => clamp((u - a) / (b - a));
const smooth = (x) => ((x = clamp(x)), x * x * x * (x * (x * 6 - 15) + 10));
const rand = (i, s) => {
  const x = Math.sin(i * 127.1 + s * 311.7) * 43758.5453;
  return x - Math.floor(x);
};

// The journey, in screens of scrolling.
const FLY = 1.5; // landed
const OPEN = FLY + 0.95; // fully open
const STEP = 0.8; // one view to the next
const VIEWS = ['hills', 'sea', 'city', 'road', 'campfire'];
const GO = OPEN + (VIEWS.length - 1) * STEP + 0.45; // starts moving through the door
const END = GO + 1; // sign-in is showing
export const JOURNEY = END + 0.15;

const FLIGHT = 40;
const OPENING = 26;
const frameName = (kind, i) => kind + String(i).padStart(2, '0');
const LAST = frameName('o', OPENING - 1);
const FOOT = 0.853; // how far down a frame the bottom step is
const PIC = [500, 1170]; // the view's own size before it is laid onto the doorway

const load = (name) =>
  new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`could not load ${name}`));
    img.src = url(name);
  });

/** matrix3d that maps a w x h box onto four corners (clockwise from top left). */
function perspective([p0, p1, p2, p3], [w, h]) {
  const [dx1, dx2, dx3] = [p1[0] - p2[0], p3[0] - p2[0], p0[0] - p1[0] + p2[0] - p3[0]];
  const [dy1, dy2, dy3] = [p1[1] - p2[1], p3[1] - p2[1], p0[1] - p1[1] + p2[1] - p3[1]];
  const det = dx1 * dy2 - dx2 * dy1;
  const g = (dx3 * dy2 - dx2 * dy3) / det;
  const e = (dx1 * dy3 - dx3 * dy1) / det;
  const col = (p, k) => [p[0] - p0[0] + k * p[0], p[1] - p0[1] + k * p[1]];
  const [a, d] = col(p1, g);
  const [b, f] = col(p3, e);
  return `matrix3d(${a / w},${d / w},0,${g / w},${b / h},${f / h},0,${e / h},0,0,1,0,${p0[0]},${p0[1]},0,1)`;
}

/** Runs the scene inside `root` until the returned function is called. `onFail` is for devices that cannot draw it. */
export function startDoor(root, { tall, onReady, onFail }) {
  const $ = (name) => root.querySelector(`[data-door="${name}"]`);
  const [stage, backCanvas, lakeCanvas, frontCanvas, airCanvas] = ['stage', 'back', 'lake', 'front', 'air'].map($);
  const [doorEl, doorCanvas, pic, camp, shade, copy, hint, end] = ['door', 'leaf', 'pic', 'camp', 'shade', 'copy', 'hint', 'end'].map($);
  const campImg = camp.querySelector('img');
  const views = [...pic.querySelectorAll('img')];
  const captions = [...root.querySelectorAll('[data-door="caption"]')];
  const [lake, air, leaf] = [lakeCanvas, airCanvas, doorCanvas].map((c) => c.getContext('2d'));

  let stopped = false;
  let raf = 0;
  let meadow;
  let petals; // sprite sheet: one petal tumbling through 32 poses
  const frames = {};
  let W = 0;
  let H = 0;
  let quality = 1; // drops on slow devices
  let shown = '';
  let u = 0;
  let [mx, my, tx, ty] = [0, 0, 0, 0];
  const rings = new Float32Array(32);
  const plate = tall ? 1300 / 2311 : 2560 / 1440;
  const water = tall ? { x: [0.12, 0.88], y: [0.315, 0.39] } : { x: [0.12, 0.88], y: [0.235, 0.335] };

  function resize(force) {
    if (!force && stage.clientWidth === W && stage.clientHeight === H) return;
    W = stage.clientWidth;
    H = stage.clientHeight;
    const dpr = window.devicePixelRatio || 1;
    meadow.size(W * Math.min(dpr, 1.5) * quality, H * Math.min(dpr, 1.5) * quality);
    for (const c of [lakeCanvas, airCanvas]) {
      c.width = W * Math.min(dpr, 2);
      c.height = H * Math.min(dpr, 2);
    }
  }

  /** The frame itself, or the nearest one that has arrived. */
  function showFrame(kind, i) {
    for (let d = 0; d < FLIGHT; d++) {
      const name = [i - d, i + d].map((j) => frameName(kind, j)).find((x) => frames[x]);
      if (!name) continue;
      if (name === shown) return;
      const img = frames[name];
      shown = name;
      if (doorCanvas.width !== img.width) doorCanvas.width = doorCanvas.height = img.width;
      else leaf.clearRect(0, 0, img.width, img.width);
      leaf.drawImage(img, 0, 0);
      const size = doorEl.offsetWidth;
      pic.style.transform = perspective(doorway[name].map(([x, y]) => [x * size, y * size]), PIC);
      return;
    }
  }

  /** Where a point of the painting is on screen: the reverse of fit() in the shader. */
  function onScreen(x, y, zoom) {
    const shape = W / H;
    let sx = (x - 0.5 - mx * 0.008) * 1.05 * zoom;
    let sy = (y - 0.5 + my * 0.008) * 1.05 * zoom;
    if (shape > plate) sy = ((sy + (1 - plate / shape) * 0.18) * shape) / plate;
    else sx *= plate / shape;
    return [(sx + 0.5) * W, (0.5 - sy) * H];
  }

  const petal = (g, t, x, y, size) => {
    const d = g.canvas.width / W;
    g.drawImage(petals, (Math.floor(t) % 32) * 128, 0, 128, 128, (x - size / 2) * d, (y - size / 2) * d, size * d, size * d);
  };

  /** Petals that come down on the lake; each landing starts a ring for the water shader. */
  function settle(t, zoom) {
    lake.clearRect(0, 0, lakeCanvas.width, lakeCanvas.height);
    const cycle = 9.5;
    const fall = 0.36;
    for (let i = 0; i < 14; i++) {
      const at = (t + i * 1.31 + 20) / cycle;
      const seed = Math.floor(at) * 31 + i * 7;
      const q = at % 1;
      const x = mix(...water.x, rand(seed, 1));
      const y = mix(...water.y, rand(seed, 2));
      const near = (water.y[1] - y) / (water.y[1] - water.y[0]);
      const size = mix(7, 19, near) * (tall ? 0.75 : 1) * Math.min(1.25, H / 800);
      if (i < 8) rings.set([x, y, q < fall ? 0 : Math.max(0.001, clamp((q - fall) / 0.34)), mix(0.07, 0.15, near)], i * 4);
      if (q < fall) {
        const e = q / fall;
        const [sx, sy] = onScreen(x - (1 - e) * 0.09 + Math.sin(e * 9 + i) * 0.012 * (1 - e), y + (1 - e) * 0.42, zoom);
        lake.globalAlpha = Math.min(1, e * 6);
        petal(lake, t * 11 + i * 3, sx, sy, size);
      } else {
        const e = (q - fall) / (1 - fall);
        const [sx, sy] = onScreen(x + e * 0.012, y + Math.sin(t * 1.3 + i) * 0.0006, zoom);
        const d = lakeCanvas.width / W;
        lake.save();
        lake.globalAlpha = Math.min(1, (1 - e) * 3.5) * 0.95;
        lake.translate(sx * d, sy * d);
        lake.scale(1, 0.42); // lying flat on the water
        lake.rotate(i + e * 0.5);
        lake.drawImage(petals, 0, 0, 128, 128, (-size / 2) * d, (-size / 2) * d, size * d, size * d);
        lake.restore();
      }
    }
  }

  /** Petals on the wind, plus a puff where the door leaves or meets the ground. */
  function blow(t, puff) {
    air.clearRect(0, 0, airCanvas.width, airCanvas.height);
    air.globalAlpha = 0.94;
    for (let i = 0; i < (tall ? 26 : 54); i++) {
      const z = rand(i, 1);
      const life = (rand(i, 2) + t * mix(0.028, 0.085, z)) % 1;
      const x = (rand(i, 3) * 1.5 - 0.35 + life * 0.75 + Math.sin(t * 0.7 + i) * 0.02) * W;
      const y = (-0.08 + life * 1.16 + Math.sin(t * 0.9 + i * 2) * 0.02) * H;
      petal(air, t * mix(7, 15, rand(i, 4)) + i * 5, x, y, mix(11, 34, z ** 2.2) * (tall ? 0.8 : 1));
    }
    if (!puff) return;
    for (let i = 0; i < 26; i++) {
      const q = clamp(puff.q * 1.25 - rand(i, 5) * 0.25);
      if (q <= 0 || q >= 1) continue;
      const a = rand(i, 6) * Math.PI * 2;
      const r = Math.sqrt(q) * puff.r * mix(0.5, 1.15, rand(i, 7));
      air.globalAlpha = Math.min(1, (1 - q) * 3);
      petal(air, t * 13 + i * 7, puff.x + Math.cos(a) * r + q * 60, puff.y + Math.sin(a) * r * 0.8 + q * q * H * 0.3, mix(12, 30, rand(i, 8)));
    }
  }

  function draw(t) {
    const size = doorEl.offsetWidth;
    const f = part(u, 0.08, FLY);
    const k = smooth(f);
    const g = part(u, GO, END);
    const go = g * g * (3 - 2 * g);

    // It stands at the water's edge, lifts off, and comes down on the near bank: both times on its own feet.
    const up = Math.sin(Math.PI * k);
    const scale = (mix(tall ? 0.3 : 0.37, tall ? 0.84 : 1.08, k ** 1.2) * H) / size;
    const ground = mix(tall ? 0.785 : 0.862, tall ? 0.84 : 0.9, k) * H;
    const lift = up ** 0.8 * H * (tall ? 0.1 : 0.15);
    const x = W / 2 + mix(W * (tall ? 0.2 : 0.225), tall ? W * 0.02 : 0, k) + up * W * (tall ? -0.04 : 0.03);
    const y = ground - lift - (FOOT - 0.5) * size * scale;
    const opened = part(u, FLY + 0.05, OPEN);
    if (f < 1) showFrame('f', Math.round(f * (FLIGHT - 1)));
    else showFrame('o', Math.round(opened * (OPENING - 1)));

    // It opens once and stays open. Only the view changes: one fades out to light, the next fades in.
    const at = (u - OPEN) / STEP;
    pic.style.visibility = opened > 0 && g < 0.06 ? 'visible' : 'hidden';
    views.forEach((el, i) => {
      const shownIn = i ? smooth(part(at, i - 0.33, i - 0.04)) : 1;
      const gone = i < views.length - 1 ? smooth(part(at, i + 0.54, i + 0.8)) : 0;
      el.style.opacity = shownIn * (1 - gone);
      el.style.transform = `translate(${-mx * 7}px,${-my * 7}px) scale(${1.07 - 0.05 * smooth(part(at, i - 0.24, i + 0.8))})`;
    });
    captions.forEach((el, i) => {
      const a = OPEN + i * STEP;
      const inn = i ? part(u, a - 0.2 * STEP, a) : part(u, OPEN - 0.3, OPEN - 0.05);
      const out = part(u, a + 0.5 * STEP, a + 0.68 * STEP);
      el.style.opacity = Math.min(inn, 1 - out);
      el.style.transform = `translateY(${(1 - inn) * 28 - out * 20}px)`;
    });

    // Going through: everything grows around the middle of the doorway.
    const [q0, q1, q2] = doorway[LAST];
    const cx = ((q0[0] + q1[0]) / 2 - 0.5) * size;
    const cy = ((q0[1] + q2[1]) / 2 - 0.5) * size;
    const wide = (W * 1.12) / ((q1[0] - q0[0]) * size * scale); // enough for the doorway to pass the sides of any screen
    const S = scale * Math.max(tall ? 6.5 : 7.5, wide) ** go;
    const X = mix(x + cx * scale, W / 2, go) - cx * S;
    const Y = mix(y + cy * scale, H / 2, go) - cy * S;
    doorEl.style.transform = `translate(${X - (size * S) / 2}px,${Y - (size * S) / 2}px) scale(${S})`;
    doorEl.style.zIndex = g > 0 ? 5 : 2;
    doorEl.style.opacity = 1 - part(g, 0.8, 1);
    if (g > 0 && frames.large && shown !== 'large') {
      doorCanvas.width = doorCanvas.height = frames.large.width;
      leaf.drawImage(frames.large, 0, 0);
      shown = 'large';
    }

    const standing = 1 - part(lift, 0, H * 0.07);
    const foot = size * scale * 0.46;
    shade.style.transform = `translate(${x - foot * 0.62}px,${ground - foot * 0.115}px) scale(${(foot * 1.3) / 1000},${(foot * 0.2) / 200})`;
    shade.style.opacity = standing * (1 - part(g, 0, 0.2));

    camp.style.visibility = g > 0 ? 'visible' : 'hidden';
    if (g > 0) {
      const [ox, oy] = [X - (size * S) / 2, Y - (size * S) / 2];
      const [left, right] = [ox + q0[0] * size * S, ox + q1[0] * size * S];
      const [top, bottom] = [oy + q0[1] * size * S, oy + q2[1] * size * S];
      const r = (right - left) / 2;
      const px = (n) => n.toFixed(1);
      camp.style.opacity = part(g, 0, 0.05);
      camp.style.clipPath = g >= 1 ? 'none' : `path('M${px(left)} ${px(bottom)}V${px(top + r)}A${px(r)} ${px(r)} 0 0 1 ${px(right)} ${px(top + r)}V${px(bottom)}Z')`;
      // the picture always covers the part of the doorway that is on screen, so it ends as a full-screen photo
      const box = { l: Math.max(left, -W * 0.02), t: Math.max(top, -H * 0.02), r: Math.min(right, W * 1.02), b: Math.min(bottom, H * 1.02) };
      const shape = campImg.naturalWidth / campImg.naturalHeight || 1.5;
      const h = Math.max((box.r - box.l) / shape, box.b - box.t);
      campImg.style.height = `${h}px`;
      campImg.style.width = `${h * shape}px`;
      campImg.style.transform = `translate(${box.l + (box.r - box.l - h * shape) * 0.45}px,${box.t + (box.b - box.t - h) / 2}px)`;
      camp.style.setProperty('--dim', part(g, 0.6, 1));
    }

    if (g < 1) {
      const travel = k + go * 2;
      if (petals) {
        settle(t, 1 + travel * 0.05);
        const leaving = f > 0.02 && f < 0.7 && { q: part(f, 0.03, 0.7), r: H * 0.3 };
        const landing = u > FLY - 0.16 && u < FLY + 0.6 && { q: part(u, FLY - 0.16, FLY + 0.6), r: H * 0.42 };
        blow(t, (leaving || landing) && { ...(leaving || landing), x, y: ground });
      }
      meadow.draw({ t, k: travel, mx, my, rings, ground: [1 - (ground + H * mix(0.004, 0.016, k)) / H, standing * (1 - part(g, 0.02, 0.25)), mix(0.42, 1, k)] });
    }
    airCanvas.style.opacity = 1 - part(g, 0.3, 0.8);

    const left = part(u, 0.14, 0.55);
    copy.style.opacity = 1 - left;
    copy.style.transform = `translateY(${-left * 60}px)`;
    hint.style.opacity = 1 - part(u, 0.05, 0.25);
    const arrived = part(u, END - 0.2, END + 0.05);
    end.style.opacity = arrived;
    end.style.transform = `translateY(${(1 - arrived) * 30}px)`;
    end.style.visibility = arrived > 0.02 ? 'visible' : 'hidden'; // out of reach of the keyboard until it is on screen
  }

  /** Phones that cannot keep up get a slightly softer meadow instead of a slow one. */
  const pace = [];
  function watchPace(ms) {
    if (quality < 0.6 || pace.push(ms) < 50) return;
    const middle = pace.sort((a, b) => a - b)[25];
    pace.length = 0;
    if (middle > 24) {
      quality *= 0.75;
      resize(true);
    }
  }

  function run() {
    const t0 = performance.now();
    let before = t0;
    const loop = (now) => {
      if (stopped) return;
      raf = requestAnimationFrame(loop);
      const beyond = root.getBoundingClientRect().bottom < 0; // reading the text below: nothing to draw
      if (!beyond) {
        const target = clamp(-root.getBoundingClientRect().top / H, 0, JOURNEY);
        const dt = Math.min(100, now - before);
        u += (target - u) * (1 - Math.exp(-dt / 125));
        if (Math.abs(target - u) < 0.0004) u = target;
        mx += (tx - mx) * 0.05;
        my += (ty - my) * 0.05;
        draw((now - t0) / 1000);
        if (now - before < 100 && u < GO) watchPace(now - before);
      }
      before = now;
    };
    raf = requestAnimationFrame(loop);
  }

  const onResize = () => meadow && resize();
  const onMouse = (e) => {
    if (e.pointerType !== 'mouse') return;
    tx = (e.clientX / window.innerWidth) * 2 - 1;
    ty = (e.clientY / window.innerHeight) * 2 - 1;
  };
  const onLost = () => !stopped && onFail();
  window.addEventListener('resize', onResize);
  window.addEventListener('pointermove', onMouse);
  backCanvas.addEventListener('webglcontextlost', onLost);

  (async () => {
    // First what the opening screen needs, then the movement, then the views inside.
    const set = tall ? 'tall' : 'wide';
    const folder = tall ? 'door-small' : 'door';
    const frame = async (name) => (frames[name] = await load(`${folder}/${name}`));
    const [sky, land, mask, twigs] = await Promise.all([load('sky'), load(`${set}-land`), load(`${set}-mask`), load(`${set}-twigs`), frame('f00')]);
    if (stopped) return;
    meadow = createMeadow(backCanvas, frontCanvas, { sky, land, mask, twigs });
    resize(true);
    run();
    onReady();
    load('petals').then((img) => (petals = img), () => {});
    const names = [...Array(FLIGHT).keys()].map((i) => frameName('f', i)).concat([...Array(OPENING).keys()].map((i) => frameName('o', i)));
    const later = (list) => Promise.all(list.map((n) => frame(n).catch(() => {}))); // a missing frame shows its neighbour
    await later(names.filter((_, i) => i % 4 === 0 || i === names.length - 1));
    VIEWS.forEach((name, i) => (views[i].src = url(name)));
    campImg.src = url('campfire');
    await later(names.filter((n) => !frames[n]));
    if (!stopped) load('door-open-large').then((img) => (frames.large = img), () => {});
  })().catch(onLost);

  return () => {
    stopped = true;
    cancelAnimationFrame(raf);
    window.removeEventListener('resize', onResize);
    window.removeEventListener('pointermove', onMouse);
    backCanvas.removeEventListener('webglcontextlost', onLost);
  };
}

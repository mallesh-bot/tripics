// The two album openings in real 3D.
// turn: photos tumble in a loose ring, snap into a standing carousel, fold down into a tilted wall, and the wall flattens into a grid.
// tunnel: a flight through a bending tunnel lined with photos, which peel off its walls into a grid.
// Either way that full-screen grid then slides into the gallery's own.
const TAU = Math.PI * 2;
const POSE = ['x', 'y', 'z', 'rx', 'ry', 'rz', 's', 'a'];
const VIEW = ['rx', 'rz', 'y'];
const LEVEL = { rx: 0, rz: 0, y: 0 };
const blend = (keys, a, b, k) => Object.fromEntries(keys.map((key) => [key, a[key] + (b[key] - a[key]) * k]));
const facing = (angle) => Math.round(angle / TAU) * TAU; // the nearest way round to facing us

/** A flat grid of about n photos that fills the screen. */
function screenGrid(n, W, H) {
  const cols = Math.max(W < H ? 3 : 4, Math.round(Math.sqrt((n * W) / H / 1.3)));
  const rows = Math.ceil(n / cols);
  const cellH = Math.max(H / rows, W / cols / 1.3) * 1.04;
  const cellW = cellH * 1.3;
  const slot = ({ i, w, h }, p) => ({
    x: ((i % cols) - (cols - 1) / 2) * cellW,
    y: (Math.floor(i / cols) - (rows - 1) / 2) * cellH,
    z: 0,
    s: Math.min((cellW * 0.95) / w, (cellH * 0.95) / h),
    rx: 0,
    ry: facing(p.ry),
    rz: 0,
    a: 1,
  });
  return { size: cols * rows, slot };
}

const SCENES = {
  turn({ W, H, count, rand, out, inOut }) {
    const S = Math.min(W, H);
    const n = Math.max(28, count); // small albums reuse photos to fill the ring
    const grid = screenGrid(n, W, H);
    const gathered = (u) => inOut((u - 0.2) / 0.22);
    return {
      n,
      perspective: 1300,
      pose({ i, w, h }, u) {
        const gather = gathered(u);
        const wall = inOut((u - 0.54 - (i / n) * 0.07) / 0.2);
        const a = out(u / 0.3 - rand(i) * 0.25);
        const angle = (i / n) * TAU + u * 3.6;
        const loose = 1 - gather;
        const wide = (0.8 + rand(i, 2) * 0.35) * (2 - a);
        const ring = { x: Math.cos(angle) * Math.min(W * 0.42, S * 0.8) * wide, y: Math.sin(angle) * H * 0.36 * wide, z: (rand(i, 3) - 0.5) * S * 0.5, s: (S * 0.17) / Math.sqrt(w * h) };
        const tall = (S * 0.3) / h;
        const R = S * 0.07 + (w * tall) / 2; // inner edges stand on a small circle, like pages round a spine
        const reel = { x: Math.cos(angle) * R, y: 0, z: Math.sin(angle) * R, s: tall };
        const p = { ...blend(['x', 'y', 'z', 's'], ring, reel, gather), rx: loose * (rand(i, 4) - 0.5) * 2.4 * (1 + u), ry: -angle + loose * (2 + rand(i, 5) * 4), rz: loose * (rand(i, 6) - 0.5) * 2, a };
        const q = blend(POSE, p, grid.slot({ i, w, h }, p), wall);
        q.z += Math.sin(Math.PI * wall) * S * 0.25;
        return q;
      },
      view(u) {
        const tilted = blend(VIEW, { rx: -0.3 * gathered(u), rz: 0, y: -H * 0.06 }, { rx: 0.8, rz: -0.42, y: 0 }, inOut((u - 0.54) / 0.24));
        return blend(VIEW, tilted, LEVEL, inOut((u - 0.76) / 0.2));
      },
      leave: (p) => ({ y: H + Math.abs(p.y) * 0.5 }), // its tile is below the fold
    };
  },

  tunnel({ W, H, rand, out, inOut }) {
    const around = 8;
    const rings = 10;
    const R = (W + H) * 0.2;
    const tall = ((TAU * R) / around) * 0.86;
    const gap = tall * 1.36;
    const depth = rings * gap;
    const camera = 800;
    const bend = (W * 0.62) / depth ** 2;
    const grid = screenGrid(24, W, H);
    return {
      n: around * rings,
      perspective: camera,
      pose({ i, w, h }, u) {
        const ring = Math.floor(i / around);
        const travel = (u * u * (3 - 2 * u) * 0.75 + u * 0.25) * gap * 5.5;
        const ahead = (((ring * gap - travel) % depth) + depth) % depth; // rings we pass rejoin at the far end
        const angle = ((i % around) + (ring % 2) / 2 + 0.25) * (TAU / around);
        const right = Math.cos(angle) > 0;
        const roll = angle + u * 0.5;
        const lean = -Math.atan(2 * bend * ahead);
        const side = Math.cos(roll) * R;
        const p = {
          x: bend * ahead ** 2 + side * Math.cos(lean),
          y: Math.sin(roll) * R,
          z: camera * 0.8 - ahead - side * Math.sin(lean),
          rx: right ? roll : Math.PI - roll,
          ry: (right ? -1 : 1) * (Math.PI / 2) + lean,
          rz: 0,
          s: Math.min((gap * 0.93) / w, tall / h),
          a: out(u / 0.25 - rand(i) * 0.2) * Math.min(1, ahead / (gap * 0.5), (depth - ahead) / (gap * 2)),
        };
        const k = inOut((u - 0.66 - rand(i, 7) * 0.06) / 0.26);
        return blend(POSE, p, i < grid.size ? grid.slot({ i, w, h }, p) : { ...p, z: p.z + camera * 0.5, a: 0 }, k); // the rest fly on past us
      },
      view: () => LEVEL,
      leave: (p) => ({ y: H + Math.abs(p.y) * 0.5, a: p.a }),
    };
  },
};

/** Adds the cards to `host` and returns draw(u, L, tiles): u is the show, L the landing, both 0..1. */
export function cards3d({ scene, host, media, images, W, H, rand, out, inOut }) {
  const { n, perspective, pose, view, leave } = SCENES[scene]({ W, H, count: media.length, rand, out, inOut });
  const stage = document.createElement('div');
  stage.className = 'intro-stage';
  host.style.perspective = `${perspective}px`;

  const size = (card, w, h) => {
    Object.assign(card, { w, h });
    Object.assign(card.el.style, { width: `${w}px`, height: `${h}px`, margin: `${-h / 2}px 0 0 ${-w / 2}px` });
  };
  const cards = [];
  for (let i = 0; i < n; i++) {
    const m = media[i % media.length];
    const img = images[i % media.length];
    if (!img) continue;
    const el = document.createElement('div');
    el.className = 'intro-card';
    el.append(i < media.length ? img : img.cloneNode());
    stage.append(el);
    const shape = Math.sqrt(Math.min(2.4, Math.max(0.56, m.width && m.height ? m.width / m.height : 1)));
    const card = { el, i, id: i < media.length ? m.id : null };
    size(card, 220 * shape, 220 / shape);
    cards.push(card);
  }
  host.querySelector('canvas').before(stage);

  let home = null; // [from, to] for each card, once the gallery's tiles are known
  const findHomes = (u, tiles) =>
    cards.map((card) => {
      const p = pose(card, u);
      const rect = card.id != null && tiles.get(card.id);
      const to = { ...p, z: 0, rx: 0, ry: facing(p.ry), rz: 0, a: 1 };
      if (!rect || rect.top >= H) return [p, { ...to, ...leave(p) }];
      // Take on the tile's own size, so the photo is sharp and exactly in place at the end.
      const area = Math.sqrt(card.w * card.h) * p.s;
      size(card, rect.width, rect.height);
      p.s = area / Math.sqrt(rect.width * rect.height);
      return [p, { ...to, x: rect.left + rect.width / 2 - W / 2, y: rect.top + rect.height / 2 - H / 2, s: 1 }];
    });

  return function draw(u, L, tiles) {
    if (L > 0) home ??= findHomes(u, tiles);
    const v = blend(VIEW, view(u), LEVEL, inOut(L / 0.85));
    stage.style.transform = `translateY(${v.y}px) rotateX(${v.rx}rad) rotateZ(${v.rz}rad)`;
    cards.forEach((card, c) => {
      const k = inOut((L - rand(card.i, 9) * 0.12) / 0.86);
      const p = home ? blend(POSE, ...home[c], k) : pose(card, u);
      card.el.style.transform = `translate3d(${p.x}px, ${p.y}px, ${p.z}px) rotateY(${p.ry}rad) rotateX(${p.rx}rad) rotateZ(${p.rz}rad) scale(${p.s})`;
      card.el.style.opacity = p.a;
      card.el.style.setProperty('--frame', 1 - k);
    });
  };
}

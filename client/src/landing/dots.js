// Below the campfire the sun comes up, and its sparks become dots that gather into a picture, then rearrange into the next one as you scroll.
// Each picture is drawn once on a small canvas and read back as dots. The graphics card does all the moving.

const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
const part = (u, a, b) => clamp((u - a) / (b - a));

const STEP = 1.1; // screens of scrolling from one picture to the next
const MOVE = 0.55; // how much of that the dots spend moving
const DAWN = 0.8; // screens of sunrise before the first picture

const SUN = '#ffc01e';
const ORANGE = '#ff941a';
const CORAL = '#f4512e';
const PINK = '#e2338a';
const BLUE = '#1f86e8';
const INK = '#234a8c';
const GREEN = '#2fa353';
const BRIGHT = [SUN, ORANGE, CORAL, PINK, BLUE, GREEN].map((k) => [1, 3, 5].map((i) => parseInt(k.slice(i, i + 2), 16) / 255));
const anyBright = () => BRIGHT[Math.floor(Math.random() * BRIGHT.length)];

// ---------- the pictures, each drawn in a 1000 x 1000 box ----------
const poly = (c, color, ...pts) => {
  c.fillStyle = color;
  c.beginPath();
  pts.forEach(([x, y], i) => (i ? c.lineTo(x, y) : c.moveTo(x, y)));
  c.closePath();
  c.fill();
};
const disc = (c, color, x, y, r) => {
  c.fillStyle = color;
  c.beginPath();
  c.arc(x, y, r, 0, 7);
  c.fill();
};
const line = (c, color, width, draw) => {
  c.strokeStyle = color;
  c.lineWidth = width;
  c.lineCap = c.lineJoin = 'round';
  c.beginPath();
  draw();
  c.stroke();
};
const erase = (c, draw) => {
  c.globalCompositeOperation = 'destination-out';
  draw();
  c.globalCompositeOperation = 'source-over';
};
const arch = (c, l, r, top, bottom) => {
  const w = (r - l) / 2;
  c.moveTo(l, bottom);
  c.lineTo(l, top + w);
  c.arc(l + w, top + w, w, Math.PI, 0);
  c.lineTo(r, bottom);
};

const PICTURES = {
  door(c) {
    const light = c.createLinearGradient(0, 120, 0, 860);
    light.addColorStop(0, SUN);
    light.addColorStop(1, ORANGE);
    c.fillStyle = light;
    c.beginPath();
    arch(c, 330, 690, 130, 850);
    c.fill();
    line(c, BLUE, 34, () => arch(c, 280, 740, 80, 850));
    // the open door, swung towards us
    c.fillStyle = BLUE;
    c.beginPath();
    c.moveTo(330, 850);
    c.lineTo(330, 300);
    c.quadraticCurveTo(290, 170, 130, 190);
    c.lineTo(130, 930);
    c.closePath();
    c.fill();
    erase(c, () => disc(c, '#000', 172, 580, 17));
    poly(c, SUN, [370, 880], [800, 880], [830, 925], [345, 925]);
    for (const [x, y, k] of [[800, 800, PINK], [865, 740, PINK], [915, 830, SUN], [60, 850, PINK]]) {
      line(c, GREEN, 9, () => (c.moveTo(x, y), c.lineTo(x + 4, 950)));
      disc(c, k, x, y, 34);
      disc(c, CORAL, x, y, 11);
    }
  },
  plane(c) {
    c.setLineDash([2, 46]);
    line(c, ORANGE, 20, () => (c.moveTo(60, 900), c.bezierCurveTo(330, 960, 520, 820, 400, 700), c.bezierCurveTo(300, 610, 220, 760, 350, 780), c.bezierCurveTo(440, 790, 490, 700, 520, 620)));
    c.setLineDash([]);
    poly(c, SUN, [960, 90], [90, 400], [400, 510]);
    poly(c, PINK, [960, 90], [400, 510], [425, 760], [530, 585]);
    poly(c, BLUE, [960, 90], [560, 570], [770, 740]);
  },
  photos(c) {
    const photo = (x, y, turn, sky, hill, sun) => {
      c.save();
      c.translate(x, y);
      c.rotate(turn);
      erase(c, () => c.fillRect(-265, -315, 530, 630));
      line(c, INK, 26, () => c.rect(-235, -285, 470, 570));
      c.fillStyle = sky;
      c.fillRect(-190, -240, 380, 370);
      erase(c, () => disc(c, '#000', 90, -130, 66));
      disc(c, sun, 90, -130, 48);
      poly(c, hill, [-190, 130], [-190, 40], [-70, -100], [40, 30], [100, -30], [190, 70], [190, 130]);
      c.restore();
    };
    photo(340, 440, -0.2, PINK, CORAL, SUN);
    photo(620, 560, 0.13, BLUE, GREEN, ORANGE);
  },
  face(c) {
    disc(c, SUN, 500, 540, 270);
    // hair
    c.fillStyle = INK;
    c.beginPath();
    c.arc(500, 500, 296, Math.PI * 0.98, Math.PI * 2.02);
    c.bezierCurveTo(740, 330, 560, 420, 480, 360);
    c.bezierCurveTo(400, 440, 260, 400, 206, 520);
    c.fill();
    erase(c, () => {
      disc(c, '#000', 400, 555, 30);
      disc(c, '#000', 600, 555, 30);
      line(c, '#000', 30, () => c.arc(500, 600, 120, 0.35, Math.PI - 0.35));
    });
    for (const [x, y, sx, sy] of [[90, 90, 1, 1], [910, 90, -1, 1], [90, 930, 1, -1], [910, 930, -1, -1]])
      line(c, PINK, 34, () => (c.moveTo(x, y + 170 * sy), c.lineTo(x, y), c.lineTo(x + 170 * sx, y)));
  },
  album(c) {
    const page = (s) => {
      c.beginPath();
      c.moveTo(500 + 12 * s, 270);
      c.bezierCurveTo(500 + 130 * s, 180, 500 + 330 * s, 190, 500 + 450 * s, 240);
      c.lineTo(500 + 450 * s, 790);
      c.bezierCurveTo(500 + 330 * s, 740, 500 + 130 * s, 730, 500 + 12 * s, 820);
      c.closePath();
    };
    for (const s of [-1, 1]) {
      page(s);
      c.fillStyle = SUN;
      c.fill();
    }
    const print = (x, y, w, h, color) => {
      erase(c, () => c.fillRect(x - 16, y - 16, w + 32, h + 32));
      c.fillStyle = color;
      c.fillRect(x, y, w, h);
    };
    print(130, 310, 270, 180, BLUE);
    print(130, 540, 120, 130, PINK);
    print(285, 540, 115, 130, ORANGE);
    // a heart on the right page
    const heart = (k) => {
      c.beginPath();
      c.moveTo(725, 480 + 150 * k);
      c.bezierCurveTo(725 - 230 * k, 480 - 10 * k, 725 - 110 * k, 480 - 170 * k, 725, 480 - 60 * k);
      c.bezierCurveTo(725 + 110 * k, 480 - 170 * k, 725 + 230 * k, 480 - 10 * k, 725, 480 + 150 * k);
      c.fill();
    };
    erase(c, () => heart(1.2));
    c.fillStyle = CORAL;
    heart(1);
    line(c, BLUE, 26, () => (c.moveTo(40, 860), c.lineTo(440, 860), c.quadraticCurveTo(500, 900, 560, 860), c.lineTo(960, 860)));
  },
  lock(c) {
    line(c, INK, 70, () => (c.moveTo(320, 470), c.lineTo(320, 310), c.arc(500, 310, 180, Math.PI, 0), c.lineTo(680, 470)));
    const body = c.createLinearGradient(0, 450, 0, 920);
    body.addColorStop(0, ORANGE);
    body.addColorStop(1, CORAL);
    c.fillStyle = body;
    c.beginPath();
    c.roundRect(200, 450, 600, 470, 70);
    c.fill();
    erase(c, () => {
      disc(c, '#000', 500, 640, 62);
      poly(c, '#000', [475, 660], [525, 660], [548, 800], [452, 800]);
    });
  },
};

// ---------- shaders ----------
const VERTEX = `
attribute vec3 a0, a1, c0, c1; attribute float seed;
uniform vec2 size; uniform float p, t, dpr, loose;
varying vec3 color; varying float glow;
void main() {
  float q = clamp((p - seed * .34) / .66, 0., 1.);
  q = q * q * q * (q * (q * 6. - 15.) + 10.);
  float away = sin(q * 3.14159);
  float turn = seed * 43.7 + away * 1.6;
  vec2 at = mix(a0.xy, a1.xy, q) + vec2(cos(turn), sin(turn) - .35) * away * loose * (.25 + fract(seed * 17.3));
  at += vec2(sin(t * .8 + seed * 41.), cos(t * .65 + seed * 73.)) * .7;
  gl_Position = vec4(at / size * vec2(2., -2.) + vec2(-1., 1.), 0., 1.);
  float dot = mix(a0.z, a1.z, q);
  gl_PointSize = max(dot, 0.) * dpr + 1.;
  color = mix(c0, c1, q);
  glow = smoothstep(0., .5, dot) * (.93 + .07 * sin(t * 1.7 + seed * 61.));
}`;
const FRAGMENT = `
precision mediump float; varying vec3 color; varying float glow;
void main() {
  float r = length(gl_PointCoord - .5);
  gl_FragColor = vec4(color, 1.) * smoothstep(.5, .4, r) * glow;
}`;

function program(gl) {
  const prog = gl.createProgram();
  for (const [type, src] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]]) {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    gl.attachShader(prog, s);
  }
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog) || 'shader failed');
  gl.useProgram(prog);
  return prog;
}

/**
 * root holds [data-dots=stage] with a canvas, the night sky [data-dots=dawn] and one [data-scene] per picture: a name from PICTURES, or words after "text:"
 * ("/" starts a new line on tall screens). Returns a function that stops it.
 */
export function startDots(root, { onFail }) {
  const stage = root.querySelector('[data-dots=stage]');
  const canvas = stage.querySelector('canvas');
  const dawn = stage.querySelector('[data-dots=dawn]');
  const scenes = [...root.querySelectorAll('[data-scene]')];
  const gl = canvas.getContext('webgl', { alpha: true, antialias: false, premultipliedAlpha: true });
  if (!gl) {
    onFail();
    return () => {};
  }

  let stopped = false;
  let raf = 0;
  let W, H, dpr, N, prog, sets, buffers, loaded;
  let u = null;
  let before = 0;

  /** Where every dot goes for one picture: [x, y, size] and [r, g, b] per dot. */
  function read(el) {
    const name = el.dataset.scene;
    let finest; // closest the dots may sit, so they still read as dots
    const c = Object.assign(document.createElement('canvas'), { width: W, height: H }).getContext('2d', { willReadFrequently: true });
    const tall = W / H < 0.8;
    if (name.startsWith('text:')) {
      const words = name.slice(5);
      const lines = tall ? words.split('/') : [words.replace('/', ' ')];
      c.font = '400 100px "Instrument Serif"';
      const widest = Math.max(...lines.map((l) => c.measureText(l).width));
      const font = Math.min((W * 0.88 * 100) / widest, (H * 0.5) / lines.length);
      finest = Math.max(3, font / 78);
      el.style.setProperty('--half', `${(lines.length * font * 0.86) / 2}px`);
      c.font = `400 ${font}px "Instrument Serif"`;
      c.textAlign = 'center';
      c.textBaseline = 'middle';
      const paint = c.createLinearGradient(W * 0.1, 0, W * 0.9, 0);
      [BLUE, PINK, CORAL, ORANGE].forEach((k, i) => paint.addColorStop(i / 3, k));
      c.fillStyle = paint;
      lines.forEach((l, i) => c.fillText(l, W / 2, H * 0.42 + (i - (lines.length - 1) / 2) * font * 0.86));
    } else {
      const box = tall ? Math.min(W * 0.8, H * 0.4) : Math.min(W * 0.42, H * 0.7);
      finest = Math.max(3.6, box / 88);
      c.translate((tall ? W / 2 : W * 0.7) - box / 2, H * (tall ? 0.29 : 0.5) - box / 2);
      c.scale(box / 1000, box / 1000);
      PICTURES[name](c);
    }
    const px = c.getImageData(0, 0, W, H).data;
    let ink = 0;
    for (let i = 3; i < px.length; i += 4) if (px[i] > 127) ink++;
    const gap = Math.max(finest, Math.sqrt(ink / (N * 0.92)));
    const found = [];
    for (let row = 0, y = gap / 2; y < H; row++, y += gap)
      for (let x = (row % 2 ? 1 : 0.5) * gap; x < W; x += gap) {
        const i = (Math.floor(y) * W + Math.floor(x)) * 4;
        if (px[i + 3] > 127) found.push([x, y, gap * 0.9, px[i] / 255, px[i + 1] / 255, px[i + 2] / 255]);
      }
    // More places than dots (rounding): drop evenly. More dots than places: some float around, the rest wait unseen.
    const keep = Math.min(found.length, N);
    const dots = Array.from({ length: keep }, (_, i) => found[Math.floor((i * found.length) / keep)]);
    const loose = Math.min(N - keep, Math.round((W * H) / 9000));
    while (dots.length < N) dots.push([Math.random() * W, Math.random() * H, dots.length < keep + loose ? 1.4 + Math.random() * 1.6 : 0, ...anyBright()]);
    return pack(dots);
  }

  // Neighbours stay roughly together: dots are handed out from left to right, with some mixing.
  const pack = (dots) => {
    const order = dots.map((d) => [d[0] + Math.random() * W * 0.3, d]).sort((a, b) => a[0] - b[0]);
    const place = new Float32Array(N * 3);
    const color = new Float32Array(N * 3);
    order.forEach(([, d], i) => {
      place.set(d.slice(0, 3), i * 3);
      color.set(d.slice(3), i * 3);
    });
    return { place, color };
  };

  const sparks = () =>
    pack(Array.from({ length: N }, (_, i) => [Math.random() * W, Math.random() ** 0.7 * H * 1.3, i % 4 ? 0 : 1.6 + Math.random() * 2.2, ...anyBright()]));

  function setup() {
    W = stage.clientWidth;
    H = stage.clientHeight;
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    N = W < 700 ? 5000 : 9000;
    canvas.width = W * dpr;
    canvas.height = H * dpr;
    gl.viewport(0, 0, canvas.width, canvas.height);
    sets = [sparks(), ...scenes.map(read)];
    loaded = -1;
    gl.bindBuffer(gl.ARRAY_BUFFER, buffers.seed);
    gl.bufferData(gl.ARRAY_BUFFER, Float32Array.from({ length: N }, Math.random), gl.STATIC_DRAW);
    gl.uniform2f(gl.getUniformLocation(prog, 'size'), W, H);
    gl.uniform1f(gl.getUniformLocation(prog, 'dpr'), dpr);
    gl.uniform1f(gl.getUniformLocation(prog, 'loose'), Math.min(W, H) * 0.3);
  }

  function draw(t) {
    // Picture i is complete at i * STEP; the dots set off for it MOVE screens earlier.
    const i = clamp(Math.floor((u + MOVE) / STEP), 0, scenes.length - 1);
    if (loaded !== i) {
      for (const [key, data] of [['a0', sets[i].place], ['a1', sets[i + 1].place], ['c0', sets[i].color], ['c1', sets[i + 1].color]]) {
        gl.bindBuffer(gl.ARRAY_BUFFER, buffers[key]);
        gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
      }
      loaded = i;
    }
    gl.uniform1f(gl.getUniformLocation(prog, 'p'), part(u, i * STEP - MOVE, i * STEP));
    gl.uniform1f(gl.getUniformLocation(prog, 't'), t);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.drawArrays(gl.POINTS, 0, N);

    dawn.style.transform = `translateY(${-100 * part(u, -DAWN, -0.08)}%)`;
    scenes.forEach((el, k) => {
      const shown = part(u, k * STEP - 0.2, k * STEP - 0.02);
      const gone = k < scenes.length - 1 ? part(u, (k + 1) * STEP - MOVE, (k + 1) * STEP - MOVE + 0.18) : 0;
      el.style.opacity = shown * (1 - gone);
      el.style.setProperty('--shift', `${(1 - shown) * 26 - gone * 20}px`);
    });
  }

  function loop(now) {
    if (stopped) return;
    raf = requestAnimationFrame(loop);
    const top = root.getBoundingClientRect().top;
    if (top > H) return; // still at the door
    const target = clamp(-top / H - DAWN, -1 - DAWN, (scenes.length - 1) * STEP);
    u = u === null ? target : u + (target - u) * (1 - Math.exp(-Math.min(100, now - before) / 125));
    before = now;
    if (Math.abs(target - u) < 0.0005) u = target;
    draw(now / 1000);
  }

  let waiting;
  const onResize = () => {
    clearTimeout(waiting);
    waiting = setTimeout(() => !stopped && buffers && (stage.clientWidth !== W || stage.clientHeight !== H) && setup(), 150);
  };
  const onLost = () => !stopped && onFail();
  window.addEventListener('resize', onResize);
  canvas.addEventListener('webglcontextlost', onLost);

  document.fonts
    .load('400 100px "Instrument Serif"')
    .then(() => {
      if (stopped) return;
      prog = program(gl);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      buffers = {};
      for (const [key, n] of [['a0', 3], ['a1', 3], ['c0', 3], ['c1', 3], ['seed', 1]]) {
        const at = gl.getAttribLocation(prog, key);
        gl.bindBuffer(gl.ARRAY_BUFFER, (buffers[key] = gl.createBuffer()));
        gl.enableVertexAttribArray(at);
        gl.vertexAttribPointer(at, n, gl.FLOAT, false, 0, 0);
      }
      setup();
      raf = requestAnimationFrame(loop);
    })
    .catch((e) => {
      console.error(e);
      onLost();
    });

  return () => {
    stopped = true;
    cancelAnimationFrame(raf);
    clearTimeout(waiting);
    window.removeEventListener('resize', onResize);
    canvas.removeEventListener('webglcontextlost', onLost);
  };
}

/** Height of the whole section, in screens. */
export const dotScreens = (scenes) => DAWN + (scenes - 1) * STEP + 1;

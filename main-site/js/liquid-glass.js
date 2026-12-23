// Liquid glass: panels drawn as a real refracting liquid, in WebGL2, with no
// dependencies. The markup and the text stay ordinary DOM; this draws only
// the glass under them.
//
//   source     the picture behind the glass (a canvas, video or image that
//              covers the viewport) is copied in every frame
//   shapes     each glass element's box is read from the DOM and becomes a
//              signed distance field; neighbours in a merge group melt
//              together where they come close
//   optics     Snell refraction through a rounded bezel, colour fringing,
//              frost, a rim light and a soft shadow
//   touch      a pressed control swells and springs back, lit from inside
//
// While it draws, <html> has the class "liquid-glass" and each element it
// draws has data-lg. Without WebGL2, or when it is turned off, neither is
// true and the page's own CSS glass shows instead.

const MAX_SHAPES = 12; // in one merge group
const PAD = 44; // room round a shape for its shadow, CSS px

const DEFAULTS = {
  source: () => null,
  // Bottom to top: { host, select, z, blocks }. The first is the page's own
  // layer. blocks: true keeps pointers off the layers under it, for modals.
  layers: [{ host: "body", select: "[data-glass]", z: 1 }],
  merge: [], // containers whose glass melts together
  mergeDistance: 14, // CSS px; shapes closer than half of this join up
  maxDpr: 2,
  light: [0, -1], // towards the light, y down
  shade: 0.7, // how strong the shadow is
  live: true, // the source changes every frame
  governor: true, // step down, then off, on a slow device
  onChange: () => {},
};

/* ---- shaders ---- */

const VERT = `#version 300 es
uniform vec4 uBounds;
uniform vec2 uView;
uniform float uFlip;
out vec2 vP;
void main() {
  vec2 c = vec2(gl_VertexID & 1, gl_VertexID >> 1);
  vP = mix(uBounds.xy, uBounds.zw, c);
  vec2 n = vP / uView * 2.0 - 1.0;
  gl_Position = vec4(n.x, n.y * uFlip, 0.0, 1.0);
}`;

const HEAD = `#version 300 es
precision highp float;
precision highp int;
in vec2 vP;
out vec4 o;
uniform vec2 uView;
`;

// Distance to a box with four corner radii: tl, tr, br, bl.
const SDF = `
float box(vec2 p, vec2 h, vec4 r4) {
  float r = p.x > 0.0 ? (p.y > 0.0 ? r4.z : r4.y) : (p.y > 0.0 ? r4.w : r4.x);
  vec2 q = abs(p) - h + r;
  return min(max(q.x, q.y), 0.0) + length(max(q, 0.0)) - r;
}`;

const COPY = `${HEAD}
uniform sampler2D uTex;
void main() { o = vec4(texture(uTex, vP / uView).rgb, 1.0); }`;

const GLASS = `${HEAD}${SDF}
uniform sampler2D uBack;
uniform float uPx;
uniform float uScale;
uniform int uN;
uniform vec4 uRect[${MAX_SHAPES}];
uniform vec4 uRad[${MAX_SHAPES}];
uniform vec4 uTint[${MAX_SHAPES}];
uniform vec4 uFx[${MAX_SHAPES}]; // alpha, bezel, frost, thickness
uniform float uMerge;
uniform vec2 uLight;
uniform vec3 uTouch;
uniform float uFringe;
uniform float uShade;

struct Mat { vec4 tint; vec4 fx; };

float map(vec2 p, out Mat m) {
  float d = 1e5;
  m = Mat(uTint[0], uFx[0]);
  for (int i = 0; i < uN; i++) {
    float e = box(p - uRect[i].xy, uRect[i].zw, uRad[i]);
    float k = max(uMerge, 0.001);
    float t = clamp(0.5 + 0.5 * (d - e) / k, 0.0, 1.0);
    m.tint = mix(m.tint, uTint[i], t);
    m.fx = mix(m.fx, uFx[i], t);
    d = mix(d, e, t) - k * t * (1.0 - t);
  }
  return d;
}
float dist(vec2 p) { Mat m; return map(p, m); }

// Four taps of a cubic B-spline: smooth where plain filtering shows a grid.
vec4 cubic(sampler2D s, vec2 uv, vec2 size, float lod) {
  vec2 x = uv * size - 0.5, f = fract(x);
  x -= f;
  vec2 f2 = f * f, f3 = f2 * f;
  vec2 w0 = (1.0 - 3.0 * f + 3.0 * f2 - f3) / 6.0;
  vec2 w1 = (4.0 - 6.0 * f2 + 3.0 * f3) / 6.0;
  vec2 w3 = f3 / 6.0, w2 = 1.0 - w0 - w1 - w3;
  vec2 g0 = w0 + w1, g1 = w2 + w3;
  vec2 a = (x - 0.5 + w1 / g0) / size, b = (x + 1.5 + w3 / g1) / size;
  return g0.y * (g0.x * textureLod(s, a, lod) + g1.x * textureLod(s, vec2(b.x, a.y), lod))
    + g1.y * (g0.x * textureLod(s, vec2(a.x, b.y), lod) + g1.x * textureLod(s, b, lod));
}
vec3 behind(vec2 p, float blur) {
  float lod = max(log2(max(blur * uScale, 1.0)), 0.0);
  vec2 uv = clamp(p / uView, 0.001, 0.999);
  if (lod < 0.05) return textureLod(uBack, uv, 0.0).rgb;
  // Whole levels, mixed: a grid sized between two of them would crawl.
  int lo = int(lod);
  vec3 a = cubic(uBack, uv, vec2(textureSize(uBack, lo)), float(lo)).rgb;
  vec3 b = cubic(uBack, uv, vec2(textureSize(uBack, lo + 1)), float(lo + 1)).rgb;
  return mix(a, b, fract(lod));
}

void main() {
  vec2 p = vP;
  Mat m;
  float d = map(p, m);
  float cover = clamp(0.5 - d * uPx, 0.0, 1.0) * m.fx.x;

  // The shadow it drops, outside its own edge only.
  float shadow = 0.0, shade = uShade * mix(0.7, 1.2, m.fx.w);
  if (cover < 1.0) {
    float s = dist(p - vec2(0.0, 7.0));
    shadow = (1.0 - smoothstep(-14.0, 26.0, s)) * shade;
    shadow += exp(-max(d, 0.0) * 0.9) * uShade * 0.55;
    shadow *= m.fx.x;
  }
  if (cover <= 0.0) { o = vec4(0.0, 0.0, 0.0, shadow); return; }

  // The bezel: a squircle's profile, steep at the rim and flat inside.
  float bezel = max(m.fx.y, 1.0);
  float x = clamp(-d / bezel, 0.0, 1.0);
  vec2 g = vec2(0.0);
  float slope = 0.0, rise = 1.0;
  if (x < 1.0) {
    g = vec2(dist(p + vec2(0.7, 0.0)) - dist(p - vec2(0.7, 0.0)),
             dist(p + vec2(0.0, 0.7)) - dist(p - vec2(0.0, 0.7)));
    g /= max(length(g), 1e-4);
    float q = 1.0 - x, q4 = max(1.0 - q * q * q * q, 1e-3);
    rise = sqrt(sqrt(q4));
    slope = min(q * q * q / (rise * rise * rise), 3.5);
  }

  // Snell's law through that surface, then down through the glass.
  vec3 n = normalize(vec3(g * slope, 1.0));
  vec3 ray = refract(vec3(0.0, 0.0, -1.0), n, 1.0 / 1.5);
  vec2 bend = ray.xy / -ray.z * bezel * (1.1 + rise) * mix(0.85, 1.25, m.fx.w);
  float blur = m.fx.z * mix(0.12, 1.0, smoothstep(0.0, 0.9, x));
  vec3 col;
  float far = length(bend);
  if (uFringe > 0.0 && far > 0.6) {
    col = vec3(behind(p + bend * (1.0 - uFringe), blur).r, behind(p + bend, blur).g,
               behind(p + bend * (1.0 + uFringe), blur).b);
  } else {
    col = behind(p + bend, blur);
  }
  col = max(mix(vec3(dot(col, vec3(0.2126, 0.7152, 0.0722))), col, 1.3), 0.0);

  // Tinted in the middle, where text sits, and clearer towards the rim.
  float tint = m.tint.a * mix(0.3, 1.0, smoothstep(0.0, 0.75, x));
  col = mix(col, m.tint.rgb, tint);

  // Light: a sheen on the bezel, and a thin bright rim on the sides facing
  // the light and away from it.
  float face = dot(g, uLight);
  float soft = 1.0 - 0.65 * m.tint.a;
  col += (1.0 - x) * (1.0 - x) * (max(face, 0.0) * 0.16 - max(-face, 0.0) * 0.07);
  // A thin dark line just inside the bright one sets the edge off.
  col -= exp(-pow((d + 3.0) / 1.2, 2.0)) * 0.09;
  float rim = exp(-pow((d + 0.9) / 0.85, 2.0));
  col += rim * (0.16 + 0.75 * face * face * (face > 0.0 ? 1.0 : 0.6));

  // Lit from inside where it is pressed.
  vec2 away = p - uTouch.xy;
  col += exp(-dot(away, away) / 2600.0) * uTouch.z * 0.24 * soft;

  col = clamp(col, 0.0, 1.0);
  o = vec4(col * cover, cover + shadow * (1.0 - cover));
}`;

/* ---- small helpers ---- */

function program(gl, frag) {
  const p = gl.createProgram();
  for (const [type, text] of [[gl.VERTEX_SHADER, VERT], [gl.FRAGMENT_SHADER, frag]]) {
    const s = gl.createShader(type);
    gl.shaderSource(s, text);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS) && !gl.isContextLost()) {
      throw new Error(`liquid glass shader: ${gl.getShaderInfoLog(s)}`);
    }
    gl.attachShader(p, s);
    gl.deleteShader(s);
  }
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS) && !gl.isContextLost()) {
    throw new Error(`liquid glass program: ${gl.getProgramInfoLog(p)}`);
  }
  const at = {};
  const count = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS) ?? 0;
  for (let i = 0; i < count; i++) {
    const name = gl.getActiveUniform(p, i).name;
    at[name.replace("[0]", "")] = gl.getUniformLocation(p, name);
  }
  return { p, at };
}

function texture(gl, w, h, format, filter, levels = 1) {
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texStorage2D(gl.TEXTURE_2D, levels, format, w, h);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, levels > 1 ? gl.LINEAR_MIPMAP_LINEAR : filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  const fbo = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
  return { tex, fbo, w, h };
}

function free(gl, t) {
  if (!t) return;
  gl.deleteTexture(t.tex);
  gl.deleteFramebuffer(t.fbo);
}

// A computed colour, as "rgba(...)" or "color(srgb ...)", to 0..1.
function colour(text) {
  const n = text.match(/-?[\d.]+(?:e-?\d+)?%?/g)?.map((v) => (v.endsWith("%") ? parseFloat(v) / 100 : parseFloat(v)));
  if (!n || n.length < 3) return [0, 0, 0, 0];
  const by = text.startsWith("rgb") ? 255 : 1;
  return [n[0] / by, n[1] / by, n[2] / by, n[3] ?? 1];
}

function corner(text, w, h) {
  const v = parseFloat(text) || 0;
  return Math.min(text.includes("%") ? (v / 100) * Math.min(w, h) : v, Math.min(w, h) / 2);
}

const match = (query) => (typeof matchMedia === "function" ? matchMedia(query) : { matches: false });

/* ---- the glass ---- */

export function createLiquidGlass(options = {}) {
  const opt = { ...DEFAULTS, ...options };
  const root = document.documentElement;
  const clearer = [match("(prefers-reduced-transparency: reduce)"), match("(forced-colors: active)")];
  const still = match("(prefers-reduced-motion: reduce)");

  const canvas = document.createElement("canvas");
  canvas.className = "lg-canvas";
  canvas.setAttribute("aria-hidden", "true");
  const gl = canvas.getContext("webgl2", {
    alpha: true, antialias: false, depth: false, stencil: false, powerPreference: "high-performance",
  });

  let wanted = true; // what the page asked for
  let broken = !gl || !("CSSPropertyRule" in window);
  let active = false;
  let tools = null; // programs and textures
  let level = 0; // how far the governor has stepped down
  let W = 1, H = 1, dpr = 1;
  let last = 0, slow = 0, slowFor = 0, loop = 0;
  let rescan = true, dirty = true, stale = true, busyUntil = 0, sinceMeasure = 0;
  const touch = { x: 0, y: 0, power: 0, target: 0 };
  let pressed = null;

  const layers = opt.layers.map((spec, i) => ({
    ...spec,
    host: typeof spec.host === "string" ? document.querySelector(spec.host) : spec.host,
    canvas: i === 0 ? canvas : null,
    items: new Map(), // element to its shape
    shapes: [], // the ones showing
  })).filter((l) => l.host);

  /* -- reading the page -- */

  // Everything a shape's look depends on is read from live styles.
  function adopt(el, layer) {
    const chain = [];
    for (let e = el; e && e !== layer.host && e !== document.body; e = e.parentElement) chain.push(getComputedStyle(e));
    const box = opt.merge.map((q) => el.closest(q)).find(Boolean) ?? el;
    return {
      el, chain, css: chain[0], group: box, press: 0, pressV: 0, seen: false,
      control: el.matches("button, a, [role=button]"),
      x: 0, y: 0, w: 0, h: 0, alpha: 1, radii: [0, 0, 0, 0], tint: [0, 0, 0, 0], frost: 0,
    };
  }

  function scan() {
    rescan = false;
    for (const layer of layers) {
      const found = new Set(layer.host.querySelectorAll(layer.select));
      for (const el of layer.items.keys()) {
        if (found.has(el)) continue;
        layer.items.delete(el);
        sizes.unobserve(el);
        el.removeAttribute("data-lg");
      }
      for (const el of found) {
        if (layer.items.has(el)) continue;
        layer.items.set(el, adopt(el, layer));
        sizes.observe(el);
        if (active) el.setAttribute("data-lg", "");
      }
    }
  }

  function measure(dt) {
    let moved = false;
    for (const layer of layers) {
      layer.shapes = [];
      for (const s of layer.items.values()) {
        const r = s.el.getBoundingClientRect();
        // Off screen counts as gone, so a long page pays for what shows.
        const gone = r.width < 1 || r.height < 1 || s.css.visibility === "hidden"
          || r.bottom < -PAD || r.top > H + PAD || r.right < -PAD || r.left > W + PAD;
        let alpha = gone ? 0 : 1;
        for (const css of gone ? [] : s.chain) alpha *= Number(css.opacity);
        if (alpha < 0.01) {
          moved ||= s.seen;
          s.seen = false;
          continue;
        }
        const x = r.left + r.width / 2, y = r.top + r.height / 2;
        if (!s.seen || x !== s.x || y !== s.y || r.width !== s.w || r.height !== s.h || alpha !== s.alpha) moved = true;
        Object.assign(s, { x, y, w: r.width, h: r.height, alpha, seen: true });
        const c = s.css;
        s.radii = [c.borderTopLeftRadius, c.borderTopRightRadius, c.borderBottomRightRadius, c.borderBottomLeftRadius]
          .map((v) => corner(v, r.width, r.height));
        const look = c.getPropertyValue("--lg-tint");
        if (look !== s.look) {
          s.look = look;
          s.tint = colour(look);
          moved = true;
        }
        const frost = Number(c.getPropertyValue("--lg-frost")) || 0;
        if (frost !== s.frost) {
          s.frost = frost;
          moved = true;
        }
        layer.shapes.push(s);
      }
    }
    // A pressed control swells, and springs back past flat when let go.
    for (const layer of layers) {
      for (const s of layer.shapes) {
        if (!s.control) continue;
        const goal = s === pressed && !still.matches ? 3.5 : 0;
        if (!goal && Math.abs(s.press) < 0.02 && Math.abs(s.pressV) < 0.5) {
          s.press = s.pressV = 0;
          continue;
        }
        const t = Math.min(dt, 1 / 30);
        s.pressV += ((goal - s.press) * 420 - s.pressV * 15) * t;
        s.press += s.pressV * t;
        moved = true;
      }
    }
    return moved;
  }

  /* -- touch -- */

  function under(x, y) {
    for (let i = layers.length - 1; i >= 0; i--) {
      for (const s of layers[i].shapes) {
        if (Math.abs(x - s.x) <= s.w / 2 && Math.abs(y - s.y) <= s.h / 2) return s;
      }
      if (layers[i].blocks && layers[i].shapes.length) return null;
    }
    return null;
  }

  const onMove = (e) => {
    if (active && touch.target) Object.assign(touch, { x: e.clientX, y: e.clientY });
  };
  const onDown = (e) => {
    if (!active) return;
    const hit = under(e.clientX, e.clientY);
    if (!hit) return;
    Object.assign(touch, { x: e.clientX, y: e.clientY, target: 1 });
    if (hit.control) pressed = hit;
    stir();
  };
  const onUp = () => {
    touch.target = 0;
    pressed = null;
  };

  /* -- watching for change -- */

  // Boxes are read every frame while something may be moving, and now and
  // then otherwise.
  const stir = () => { busyUntil = performance.now() + 700; };
  const sizes = new ResizeObserver(stir);
  const mutations = new MutationObserver((list) => {
    if (list.some((m) => m.type === "childList" && [...m.addedNodes, ...m.removedNodes].some((n) => n.nodeType === 1 && n !== canvas))) rescan = true;
    stir();
  });
  const events = [
    [window, "pointermove", onMove], [window, "pointerdown", onDown], [window, "pointerup", onUp],
    [window, "pointercancel", onUp], [window, "resize", stir], [window, "scroll", stir],
    [document, "transitionrun", stir], [document, "transitionend", stir], [document, "animationstart", stir],
    [document, "pointerover", stir], [document, "focusin", stir],
  ];
  // Captured, since a scroll inside the page does not bubble.
  const listen = { passive: true, capture: true };

  /* -- GPU resources -- */

  function build() {
    gl.bindVertexArray(gl.createVertexArray());
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    tools = {
      copy: program(gl, COPY),
      glass: program(gl, GLASS),
      source: null, sourceW: 0, sourceH: 0,
      back: null,
      laid: false, // back holds the picture alone
    };
  }

  function size() {
    const box = canvas.getBoundingClientRect();
    const w = Math.max(1, box.width || innerWidth), h = Math.max(1, box.height || innerHeight);
    const cap = level > 0 ? 1 : opt.maxDpr;
    const ratio = Math.min(window.devicePixelRatio || 1, cap);
    if (w === W && h === H && ratio === dpr && tools.back) return;
    [W, H, dpr] = [w, h, ratio];
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    // The picture behind only needs to be this sharp.
    const scale = Math.min(dpr, 1.5);
    const bw = Math.round(W * scale), bh = Math.round(H * scale);
    free(gl, tools.back);
    tools.back = texture(gl, bw, bh, gl.RGBA8, gl.LINEAR, Math.floor(Math.log2(Math.max(bw, bh))) + 1);
    tools.laid = false;
    dirty = true;
  }

  function draw(tool, target, w, h, set, bounds = [0, 0, W, H]) {
    gl.useProgram(tool.p);
    gl.bindFramebuffer(gl.FRAMEBUFFER, target);
    gl.viewport(0, 0, w, h);
    gl.uniform2f(tool.at.uView, W, H);
    gl.uniform4fv(tool.at.uBounds, bounds);
    gl.uniform1f(tool.at.uFlip, target ? 1 : -1);
    set(tool.at);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  function bind(unit, tex, at) {
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.uniform1i(at, unit);
  }

  const box4 = (s) => [s.x, s.y, s.w / 2 + s.press, s.h / 2 + s.press];

  /* -- drawing -- */

  function upload(picture) {
    const w = picture.videoWidth || picture.naturalWidth || picture.width;
    const h = picture.videoHeight || picture.naturalHeight || picture.height;
    if (!w || !h) return false;
    gl.activeTexture(gl.TEXTURE0);
    if (tools.sourceW !== w || tools.sourceH !== h) {
      free(gl, tools.source);
      tools.source = texture(gl, w, h, gl.RGBA8, gl.LINEAR);
      tools.sourceW = w;
      tools.sourceH = h;
    }
    gl.bindTexture(gl.TEXTURE_2D, tools.source.tex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, picture);
    tools.laid = false;
    return true;
  }

  // The picture into the texture the glass bends.
  function lay() {
    if (tools.laid) return;
    gl.disable(gl.BLEND);
    draw(tools.copy, tools.back.fbo, tools.back.w, tools.back.h, (at) => bind(0, tools.source.tex, at.uTex));
    mips();
    tools.laid = true;
  }

  function mips() {
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tools.back.tex);
    gl.generateMipmap(gl.TEXTURE_2D);
  }

  function groups(layer) {
    const by = new Map();
    for (const s of layer.shapes) {
      const list = by.get(s.group) ?? [];
      if (list.length < MAX_SHAPES) by.set(s.group, [...list, s]);
    }
    return by.values();
  }

  function paint(layer, target, w, h) {
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    const dark = getComputedStyle(root).colorScheme.includes("dark");
    const length = Math.hypot(...opt.light) || 1;
    const picture = target ? tools.under.tex : tools.back.tex;
    for (const list of groups(layer)) {
      const bounds = [Infinity, Infinity, -Infinity, -Infinity];
      for (const s of list) {
        bounds[0] = Math.min(bounds[0], s.x - s.w / 2 - PAD);
        bounds[1] = Math.min(bounds[1], s.y - s.h / 2 - PAD);
        bounds[2] = Math.max(bounds[2], s.x + s.w / 2 + PAD);
        bounds[3] = Math.max(bounds[3], s.y + s.h / 2 + PAD);
      }
      draw(tools.glass, target, w, h, (at) => {
        bind(0, picture, at.uBack);
        gl.uniform1f(at.uPx, w / W);
        gl.uniform1f(at.uScale, tools.back.w / W);
        gl.uniform1i(at.uN, list.length);
        gl.uniform4fv(at.uRect, list.flatMap(box4));
        gl.uniform4fv(at.uRad, list.flatMap((s) => s.radii.map((r) => r + s.press)));
        gl.uniform4fv(at.uTint, list.flatMap((s) => s.tint));
        gl.uniform4fv(at.uFx, list.flatMap((s) => {
          const half = Math.min(s.w, s.h) / 2;
          return [s.alpha, Math.min(half, Math.max(10, Math.min(24, Math.max(...s.radii)))), s.frost, Math.min(1, Math.max(0, (half - 24) / 120))];
        }));
        // glass-blobs.js asks for a longer reach while drops are moving.
        const reach = Math.max(opt.mergeDistance, Number(list[0].group.getAttribute("data-drop-reach")) || 0);
        gl.uniform1f(at.uMerge, list.length > 1 ? reach : 0);
        gl.uniform2f(at.uLight, opt.light[0] / length, opt.light[1] / length);
        gl.uniform3f(at.uTouch, touch.x, touch.y, touch.power);
        gl.uniform1f(at.uFringe, level > 0 ? 0 : 0.035);
        gl.uniform1f(at.uShade, (dark ? 0.34 : 0.17) * opt.shade);
      }, bounds);
    }
  }

  // Lower layers are drawn into the picture behind, so upper glass bends
  // them too. A texture cannot be read and drawn at once: they read a copy.
  function bake(layer) {
    const { back } = tools;
    if (tools.under?.w !== back.w || tools.under?.h !== back.h) {
      free(gl, tools.under);
      tools.under = texture(gl, back.w, back.h, gl.RGBA8, gl.LINEAR, Math.floor(Math.log2(Math.max(back.w, back.h))) + 1);
    }
    gl.disable(gl.BLEND);
    draw(tools.copy, tools.under.fbo, back.w, back.h, (at) => bind(0, back.tex, at.uTex));
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tools.under.tex);
    gl.generateMipmap(gl.TEXTURE_2D);
    paint(layer, back.fbo, back.w, back.h);
    mips();
    tools.laid = false;
  }

  function sheet(layer) {
    if (!layer.canvas) {
      layer.canvas = document.createElement("canvas");
      layer.canvas.className = "lg-canvas";
      layer.canvas.setAttribute("aria-hidden", "true");
      layer.canvas.style.zIndex = layer.z ?? -1;
      layer.host.prepend(layer.canvas);
      layer.ink = layer.canvas.getContext("2d");
    }
    if (layer.canvas.width !== canvas.width || layer.canvas.height !== canvas.height) {
      layer.canvas.width = canvas.width;
      layer.canvas.height = canvas.height;
    }
  }

  function clear() {
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
  }

  // Draws one frame. Call it straight after the source is drawn, in the
  // same task: a WebGL source's picture is gone once the task ends.
  function frame(now = performance.now()) {
    const should = wanted && !broken && level < 2 && !clearer.some((q) => q.matches) && !gl.isContextLost();
    if (!should) return void show(false);
    const gap = last ? now - last : 16;
    const dt = Math.min(0.05, gap / 1000);
    last = now;

    try {
      if (!tools) build();
      if (rescan) scan();
      size();
      let moved = false;
      if (now < busyUntil || dirty || pressed || ++sinceMeasure > 20) {
        sinceMeasure = 0;
        moved = measure(dt);
        if (moved) stir();
      }
      touch.power += (touch.target - touch.power) * Math.min(1, dt * 12);
      const lit = touch.power > 0.01;
      if (active && !opt.live && !moved && !lit && !dirty) return;

      const picture = opt.source();
      if (!picture) return;
      // A still picture is copied in once, not every time a panel moves.
      if (opt.live || stale || !tools.source) {
        if (!upload(picture)) return;
        stale = false;
      }
      lay();
      dirty = false;

      const above = layers.slice(1).filter((l) => l.shapes.length);
      if (above.length) {
        // The page's own layer goes last: it is the canvas the others borrow.
        bake(layers[0]);
        above.forEach((l, i) => {
          sheet(l);
          clear();
          paint(l, null, canvas.width, canvas.height);
          l.ink.clearRect(0, 0, l.canvas.width, l.canvas.height);
          l.ink.drawImage(canvas, 0, 0);
          if (i < above.length - 1) bake(l);
        });
        lay();
      }
      clear();
      paint(layers[0], null, canvas.width, canvas.height);

      // An emptied layer gives its memory back.
      for (const l of layers.slice(1)) {
        if (!l.shapes.length && l.canvas?.width) l.canvas.width = l.canvas.height = 0;
      }
      show(true);
      if (opt.governor) govern(gap);
    } catch (cause) {
      console.warn("liquid glass is off:", cause);
      broken = true;
      show(false);
    }
  }

  // Two seconds under about 25 frames a second: fewer pixels first, then
  // back to plain CSS glass.
  function govern(gap) {
    if (gap > 1000) return; // a tab coming back, not a slow frame
    slow += (gap - slow) * 0.05;
    slowFor = slow > 40 ? slowFor + gap : 0;
    if (slowFor < 2000) return;
    level++;
    slow = slowFor = 0;
    dirty = true;
  }

  function show(on) {
    if (on === active) return;
    active = on;
    root.classList.toggle("liquid-glass", on);
    for (const l of layers) {
      for (const el of l.items.keys()) el.toggleAttribute("data-lg", on);
      if (!on && l.canvas) l.canvas.width = l.canvas.height = 0;
    }
    if (!on) W = 0; // sized afresh if it comes back
    opt.onChange(on);
  }

  canvas.addEventListener("webglcontextlost", (e) => {
    e.preventDefault();
    tools = null;
    show(false);
  });

  if (!broken) {
    canvas.style.zIndex = layers[0].z ?? 1;
    layers[0].host.prepend(canvas);
    mutations.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "style", "hidden"] });
    mutations.observe(root, { attributes: true });
    events.forEach(([on, type, fn]) => on.addEventListener(type, fn, listen));
  }

  return {
    frame,
    get active() { return active; },
    // For a page with no drawing loop of its own.
    start() {
      const tick = (now) => { frame(now); loop = requestAnimationFrame(tick); };
      loop ||= requestAnimationFrame(tick);
    },
    // The source changed, where live is false.
    invalidate() { dirty = stale = true; },
    setEnabled(on) { wanted = Boolean(on); },
    destroy() {
      cancelAnimationFrame(loop);
      events.forEach(([on, type, fn]) => on.removeEventListener(type, fn, listen));
      mutations.disconnect();
      sizes.disconnect();
      wanted = false;
      show(false);
      layers.forEach((l) => l.canvas?.remove());
      gl?.getExtension("WEBGL_lose_context")?.loseContext();
    },
  };
}

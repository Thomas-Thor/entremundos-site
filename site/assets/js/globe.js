// Hero globe (OWNER 10.12.2026): a light 3D globe drawn on one canvas, no libraries. Land dots from the
// existing map build (Natural Earth), the same market network as the map below (approved aggregates only),
// slow rotation and golden great-circle arcs that form one after another. Pauses off screen and in a hidden
// tab; a single still frame with "reduce motion"; returns false where a canvas cannot be used, so the page
// keeps the static artwork.
import { GLOBE_LAND, GLOBE_HUBS } from "./globe-data.js";

const DEG = Math.PI / 180;
const GOLD = [216, 184, 128];
const IVORY = [246, 234, 208];
const ARC_POINTS = 72;
const DRAW_MS = 2500; // an arc takes two and a half seconds to form (OWNER 10.12: slightly faster)
const HOLD_MS = 9000;
const FADE_MS = 2600;
const LAUNCH_MS = 1600; // a new arc about every one and a half seconds
const SPIN = 360 / 140; // degrees per second: one turn in about two and a half minutes
const TILT = 16;

function decode(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  const pairs = new Int16Array(bytes.buffer);
  const n = pairs.length / 2;
  const xyz = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) xyz.set(unit(pairs[2 * i] / 10, pairs[2 * i + 1] / 10), 3 * i);
  return xyz;
}

function unit(lon, lat) {
  const c = Math.cos(lat * DEG);
  return [c * Math.sin(lon * DEG), Math.sin(lat * DEG), c * Math.cos(lon * DEG)];
}

// Great-circle points from a to b, lifted above the surface in the middle (longer arcs rise higher).
function arcPoints(a, b) {
  const dot = Math.min(1, Math.max(-1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2]));
  const omega = Math.acos(dot);
  const sin = Math.sin(omega) || 1;
  const lift = 0.05 + 0.2 * (omega / Math.PI);
  const out = new Float32Array((ARC_POINTS + 1) * 3);
  for (let i = 0; i <= ARC_POINTS; i++) {
    const t = i / ARC_POINTS;
    const wa = Math.sin((1 - t) * omega) / sin, wb = Math.sin(t * omega) / sin;
    const r = 1 + lift * Math.sin(Math.PI * t);
    out[3 * i] = (wa * a[0] + wb * b[0]) * r;
    out[3 * i + 1] = (wa * a[1] + wb * b[1]) * r;
    out[3 * i + 2] = (wa * a[2] + wb * b[2]) * r;
  }
  return out;
}

const ease = (t) => 0.5 - Math.cos(Math.PI * Math.min(1, Math.max(0, t))) / 2;
const rgba = (c, a) => `rgba(${c[0]},${c[1]},${c[2]},${a.toFixed(3)})`;

export function capable() {
  const canvas = document.createElement("canvas");
  if (!canvas.getContext || !canvas.getContext("2d")) return false;
  const cores = navigator.hardwareConcurrency || 4;
  const memory = navigator.deviceMemory || 4;
  return !(cores <= 2 && memory <= 2); // very weak devices keep the static artwork
}

export function mountGlobe(host, { reduceMotion = false } = {}) {
  if (!capable()) return null;
  const canvas = document.createElement("canvas");
  canvas.className = "globe-canvas";
  canvas.setAttribute("aria-hidden", "true");
  host.append(canvas);
  const ctx = canvas.getContext("2d");
  const land = decode(GLOBE_LAND);
  const dots = land.length / 3;
  const phone = window.matchMedia("(hover: none) and (pointer: coarse)").matches;
  const frameMs = phone ? 1000 / 30 : 1000 / 60;
  const maxArcs = phone ? 6 : 8;
  const buckets = 10;
  const bucketXY = Array.from({ length: buckets }, () => new Float32Array(dots * 2));
  const bucketN = new Int32Array(buckets);

  let size = 0, dpr = 1, radius = 0, cx = 0, cy = 0, layerBack = null, layerFront = null;
  // Opening view on the continents (OWNER 10.12): Europe and Africa in the middle, both Americas on the left.
  let lon0 = -42, lat0 = TILT + 6, velocity = 0, dragging = false, lastX = 0, lastY = 0;
  let network = { hubs: [], links: [] }, queue = [], arcs = [], nextLaunch = 0, cursor = 0;
  let running = false, visible = true, raf = 0, last = 0, startedAt = 0;

  // View transform: centre longitude lon0, tilt lat0; returns [screen x, screen y, depth].
  let cl = 1, sl = 0, ct = 1, st = 0;
  function view() {
    cl = Math.cos(lon0 * DEG); sl = Math.sin(lon0 * DEG); ct = Math.cos(lat0 * DEG); st = Math.sin(lat0 * DEG);
  }
  function project(x, y, z, out) {
    const x1 = x * cl - z * sl;
    const z1 = x * sl + z * cl;
    const y2 = y * ct - z1 * st;
    const z2 = y * st + z1 * ct;
    out[0] = cx + radius * x1; out[1] = cy - radius * y2; out[2] = z2; out[3] = x1 * x1 + y2 * y2;
  }

  // Soft golden glow drawn once and reused (no gradient objects per frame).
  let haloSprite = null, headSprite = null;
  function sprite(inner, outer) {
    const c = document.createElement("canvas");
    c.width = c.height = 64;
    const g = c.getContext("2d");
    const grad = g.createRadialGradient(32, 32, 0, 32, 32, 32);
    grad.addColorStop(0, inner); grad.addColorStop(0.35, outer); grad.addColorStop(1, rgba(GOLD, 0));
    g.fillStyle = grad; g.fillRect(0, 0, 64, 64);
    return c;
  }

  function layers() {
    haloSprite ??= sprite(rgba(GOLD, 0.9), rgba(GOLD, 0.35));
    headSprite ??= sprite(rgba(IVORY, 1), rgba(GOLD, 0.5));
    const make = () => { const c = document.createElement("canvas"); c.width = c.height = size; return c; };
    layerBack = make();
    const b = layerBack.getContext("2d");
    const glow = b.createRadialGradient(cx, cy, radius * 0.9, cx, cy, radius * 1.42);
    glow.addColorStop(0, rgba(GOLD, 0.2)); glow.addColorStop(0.35, rgba(GOLD, 0.07)); glow.addColorStop(1, rgba(GOLD, 0));
    b.fillStyle = glow; b.fillRect(0, 0, size, size);
    const body = b.createRadialGradient(cx - radius * 0.38, cy - radius * 0.42, radius * 0.1, cx, cy, radius);
    body.addColorStop(0, "rgba(38,46,62,0.96)"); body.addColorStop(0.55, "rgba(13,18,28,0.97)"); body.addColorStop(1, "rgba(5,7,11,0.98)");
    b.fillStyle = body; b.beginPath(); b.arc(cx, cy, radius, 0, Math.PI * 2); b.fill();
    layerFront = make();
    const f = layerFront.getContext("2d");
    const rimLight = f.createRadialGradient(cx, cy, radius * 0.82, cx, cy, radius);
    rimLight.addColorStop(0, rgba(GOLD, 0)); rimLight.addColorStop(1, rgba(GOLD, 0.16));
    f.fillStyle = rimLight; f.beginPath(); f.arc(cx, cy, radius, 0, Math.PI * 2); f.fill();
    const rim = f.createLinearGradient(cx - radius, cy - radius, cx + radius, cy + radius);
    rim.addColorStop(0, rgba(IVORY, 0.75)); rim.addColorStop(0.45, rgba(GOLD, 0.35)); rim.addColorStop(1, rgba(IVORY, 0.6));
    f.strokeStyle = rim; f.lineWidth = Math.max(1, dpr * 1.1); f.beginPath(); f.arc(cx, cy, radius, 0, Math.PI * 2); f.stroke();
    const shine = f.createRadialGradient(cx - radius * 0.45, cy - radius * 0.5, 0, cx - radius * 0.45, cy - radius * 0.5, radius * 0.75);
    shine.addColorStop(0, "rgba(255,255,255,0.07)"); shine.addColorStop(1, "rgba(255,255,255,0)");
    f.fillStyle = shine; f.beginPath(); f.arc(cx, cy, radius, 0, Math.PI * 2); f.fill();
  }

  function resize() {
    const css = Math.max(1, Math.round(host.clientWidth));
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    const next = Math.round(css * dpr);
    if (next === size) return;
    size = next;
    canvas.width = canvas.height = size;
    radius = size * 0.4; cx = size / 2; cy = size / 2;
    layers();
    if (!running) draw(performance.now());
  }

  const p = new Float32Array(4), q = new Float32Array(4);
  // Meridians every 30 degrees and parallels at 0 and +-30/60, precomputed once as unit vectors.
  const graticule = [];
  for (let lon = -180; lon < 180; lon += 30) graticule.push(Array.from({ length: 33 }, (_, i) => unit(lon, -80 + i * 5)));
  for (let lat = -60; lat <= 60; lat += 30) graticule.push(Array.from({ length: 73 }, (_, i) => unit(-180 + i * 5, lat)));
  function drawGraticule() {
    ctx.lineWidth = Math.max(0.6, dpr * 0.5);
    ctx.strokeStyle = rgba(GOLD, 0.07);
    ctx.beginPath();
    for (const line of graticule) {
      let open = false;
      for (const u of line) {
        project(u[0], u[1], u[2], p);
        if (p[2] > 0) { if (open) ctx.lineTo(p[0], p[1]); else ctx.moveTo(p[0], p[1]); open = true; } else open = false;
      }
    }
    ctx.stroke();
  }

  function drawLand() {
    bucketN.fill(0);
    for (let i = 0; i < dots; i++) {
      project(land[3 * i], land[3 * i + 1], land[3 * i + 2], p);
      // back hemisphere: a faint glass-like trace; front: brighter towards the centre
      const level = p[2] <= 0 ? (!phone && p[2] > -0.85 ? 0 : -1) : 1 + Math.min(buckets - 2, Math.floor(Math.pow(p[2], 0.7) * (buckets - 1)));
      if (level < 0) continue;
      const k = bucketN[level]++;
      bucketXY[level][2 * k] = p[0]; bucketXY[level][2 * k + 1] = p[1];
    }
    const base = Math.max(1.1, radius / 190);
    for (let level = 0; level < buckets; level++) {
      const n = bucketN[level];
      if (!n) continue;
      const depth = level === 0 ? 0 : level / (buckets - 1);
      ctx.fillStyle = level === 0 ? rgba(GOLD, 0.08) : rgba(IVORY, 0.2 + 0.74 * depth);
      const s = level === 0 ? base * 0.8 : base * (0.75 + 0.5 * depth);
      const h = s / 2;
      const xy = bucketXY[level];
      for (let k = 0; k < n; k++) ctx.fillRect(xy[2 * k] - h, xy[2 * k + 1] - h, s, s);
    }
  }

  const front = (pt) => pt[2] > 0 || (pt[3] > 1 && pt[2] > -0.35);

  function drawArc(arc, now) {
    const age = now - arc.born;
    const grow = ease(age / DRAW_MS);
    const fade = age > DRAW_MS + HOLD_MS ? 1 - Math.min(1, (age - DRAW_MS - HOLD_MS) / FADE_MS) : 1;
    if (fade <= 0) return false;
    const end = Math.max(1, Math.round(grow * ARC_POINTS));
    const pts = arc.points;
    for (const [width, alpha] of [[4.2, 0.1], [1.5, 0.85]]) {
      ctx.lineWidth = width * dpr;
      ctx.strokeStyle = rgba(width > 2 ? GOLD : IVORY, alpha * fade * (arc.trunk ? 1 : 0.72));
      ctx.beginPath();
      let open = false;
      for (let i = 0; i <= end; i++) {
        project(pts[3 * i], pts[3 * i + 1], pts[3 * i + 2], p);
        if (front(p)) { if (open) ctx.lineTo(p[0], p[1]); else ctx.moveTo(p[0], p[1]); open = true; } else open = false;
      }
      ctx.stroke();
    }
    // The forming tip, then once the arc stands a calm light travels along it (every few seconds).
    let at = -1;
    if (grow < 1) at = end;
    else {
      const travel = (age - DRAW_MS - 700) % 3300;
      if (travel >= 0 && travel < 1800 && fade > 0.5) at = Math.round(ease(travel / 1800) * ARC_POINTS);
    }
    if (at >= 0) {
      project(pts[3 * at], pts[3 * at + 1], pts[3 * at + 2], q);
      if (front(q)) {
        const r = (grow < 1 ? 9 : 7) * dpr;
        ctx.globalAlpha = grow < 1 ? 0.95 : 0.8 * fade;
        ctx.drawImage(headSprite, q[0] - r, q[1] - r, 2 * r, 2 * r);
        ctx.globalAlpha = 1;
      }
    }
    return true;
  }

  function drawHubs(now) {
    const active = new Set(arcs.flatMap((a) => [a.from, a.to]));
    for (const hub of network.hubs) {
      project(hub.u[0], hub.u[1], hub.u[2], p);
      if (p[2] <= 0.02) continue;
      const lit = active.has(hub.label);
      const pulse = 0.5 + 0.5 * Math.sin(now / 1400 + hub.phase);
      const halo = (5 + 4 * pulse + hub.tier) * dpr;
      ctx.globalAlpha = (lit ? 0.55 : 0.3) * p[2];
      ctx.drawImage(haloSprite, p[0] - halo, p[1] - halo, 2 * halo, 2 * halo);
      ctx.globalAlpha = 1;
      ctx.fillStyle = rgba(lit ? [255, 250, 240] : IVORY, 0.6 + 0.4 * p[2]);
      ctx.beginPath(); ctx.arc(p[0], p[1], (1.2 + hub.tier * 0.35) * dpr, 0, Math.PI * 2); ctx.fill();
    }
  }

  function launch(now) {
    if (!queue.length || arcs.length >= maxArcs || now < nextLaunch) return;
    // The next arc whose middle faces the viewer, so every connection is seen while it forms.
    for (let tries = 0; tries < queue.length; tries++) {
      const link = queue[cursor % queue.length];
      cursor++;
      const mid = link.points;
      project(mid[3 * (ARC_POINTS >> 1)], mid[3 * (ARC_POINTS >> 1) + 1], mid[3 * (ARC_POINTS >> 1) + 2], p);
      if (p[2] > 0.12 && !arcs.some((a) => a.link === link)) {
        arcs.push({ link, points: link.points, from: link.from, to: link.to, trunk: link.trunk, born: now });
        nextLaunch = now + LAUNCH_MS;
        return;
      }
    }
    nextLaunch = now + 400;
  }

  function draw(now) {
    view();
    ctx.clearRect(0, 0, size, size);
    if (layerBack) ctx.drawImage(layerBack, 0, 0);
    drawGraticule();
    drawLand();
    if (reduceMotion) {
      for (const link of queue) drawArc({ ...link, born: now - DRAW_MS - 1 }, now);
    } else {
      launch(now);
      arcs = arcs.filter((arc) => drawArc(arc, now));
    }
    drawHubs(now);
    if (layerFront) ctx.drawImage(layerFront, 0, 0);
  }

  function frame(now) {
    raf = 0;
    if (!running) return;
    if (now - last >= frameMs - 1) {
      const dt = Math.min(100, now - (last || now));
      last = now;
      if (!dragging) {
        velocity *= 0.94;
        // The open Pacific passes about twice as fast, so the continents stay in view longer.
        const centre = ((lon0 % 360) + 540) % 360 - 180;
        const pace = Math.abs(centre) > 125 ? 2.2 : 1;
        lon0 -= (SPIN * pace * dt) / 1000 + velocity;
      }
      draw(now);
    }
    raf = requestAnimationFrame(frame);
  }

  function update() {
    const should = visible && !document.hidden && !reduceMotion;
    if (should && !running) { running = true; last = 0; raf = requestAnimationFrame(frame); }
    if (!should && running) { running = false; if (raf) cancelAnimationFrame(raf); raf = 0; }
  }

  // Drag to turn the globe (touch: horizontal only, the page still scrolls vertically).
  canvas.addEventListener("pointerdown", (e) => {
    dragging = true; lastX = e.clientX; lastY = e.clientY; velocity = 0;
    canvas.setPointerCapture?.(e.pointerId);
  });
  canvas.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    const dx = e.clientX - lastX, dy = e.clientY - lastY;
    lastX = e.clientX; lastY = e.clientY;
    lon0 -= dx * 0.3; velocity = dx * 0.3 * 0.25;
    if (e.pointerType !== "touch") lat0 = Math.max(-10, Math.min(45, lat0 + dy * 0.2));
    if (!running) draw(performance.now());
  });
  const release = () => { dragging = false; };
  canvas.addEventListener("pointerup", release);
  canvas.addEventListener("pointercancel", release);

  new ResizeObserver(resize).observe(host);
  if ("IntersectionObserver" in window) {
    new IntersectionObserver((entries) => { visible = entries.some((e) => e.isIntersecting); update(); }, { threshold: 0.05 }).observe(host);
  }
  document.addEventListener("visibilitychange", update);
  resize();
  startedAt = performance.now();
  nextLaunch = startedAt + 1200; // the first connection forms shortly after the globe appears
  update();

  return {
    // nodes: [{label, tier}], links: [[fromLabel, toLabel, trunk]] from the approved aggregates.
    setNetwork(nodes, links) {
      const known = (label) => Array.isArray(GLOBE_HUBS[label]);
      network.hubs = nodes.filter((n) => known(n.label)).map((n, i) => ({
        label: n.label, tier: n.tier || 1, phase: i * 1.7, u: unit(GLOBE_HUBS[n.label][0], GLOBE_HUBS[n.label][1]) }));
      const trunks = links.filter((l) => l[2]), spokes = links.filter((l) => !l[2]);
      queue = [...trunks, ...spokes].filter(([a, b]) => known(a) && known(b)).map(([a, b, trunk]) => ({
        from: a, to: b, trunk: !!trunk,
        points: arcPoints(unit(GLOBE_HUBS[a][0], GLOBE_HUBS[a][1]), unit(GLOBE_HUBS[b][0], GLOBE_HUBS[b][1])) }));
      cursor = 0;
      if (!running) draw(performance.now());
    },
    canvas,
  };
}

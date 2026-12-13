import * as THREE from 'three';

/**
 * Procedural CanvasTextures for the boat: weathered hull plating, worn steel deck, dirty
 * white superstructure paint, window glow and crab-pot netting.
 *
 * Every surface gets three maps: albedo (sRGB), "ORM" (R = clearcoat/wetness, G = roughness,
 * linear) and a tangent-space normal map derived from a procedural height field.
 */

/** Side-projection UV layout for the hull: port in u 0..0.5, starboard in 0.5..1. */
export const HULL_UV = { zMin: -7.3, zMax: 7.7, yMin: -1.75, yMax: 3.35 };

/** u for a hull point on the given side (+1 port, -1 starboard). Port runs bow->stern so text reads correctly. */
export function hullU(side: number, z: number): number {
  const zn = (z - HULL_UV.zMin) / (HULL_UV.zMax - HULL_UV.zMin);
  return side > 0 ? 0.5 * (1 - zn) : 0.5 + 0.5 * zn;
}

export function hullV(y: number): number {
  return (y - HULL_UV.yMin) / (HULL_UV.yMax - HULL_UV.yMin);
}

export interface HullTexInput {
  sheerAt(z: number): number;
  /** Deck height at the ship's side (where scuppers and freeing ports sit). */
  deckAt(z: number): number;
  freeingPorts: { z: number; w: number; h: number }[];
  scuppers: number[];
  hawse: { z: number; y: number };
  fenders: number[];
  /** z of the pot-hauling station (starboard side gets heavy scraping there). */
  haulerZ: number;
  name: string;
  reg: string;
}

export interface MaterialMaps {
  map: THREE.CanvasTexture;
  orm: THREE.CanvasTexture;
  normal: THREE.CanvasTexture;
}

// ---------------------------------------------------------------------------------------
// Small helpers

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function canvas(w: number, h: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true })!;
  return [c, ctx];
}

/** Tileable fbm value-noise canvas (grey in RGB, alpha 255). */
function noiseCanvas(size: number, cells: number, octaves: number, seed: number): HTMLCanvasElement {
  const r = rng(seed);
  const lat: Float32Array[] = [];
  for (let o = 0; o < octaves; o++) {
    const n = cells << o;
    const a = new Float32Array(n * n);
    for (let i = 0; i < a.length; i++) a[i] = r();
    lat.push(a);
  }
  const [c, ctx] = canvas(size, size);
  const img = ctx.createImageData(size, size);
  const d = img.data;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let v = 0;
      let amp = 0.5;
      let norm = 0;
      for (let o = 0; o < octaves; o++) {
        const n = cells << o;
        const fx = (x / size) * n;
        const fy = (y / size) * n;
        const ix = Math.floor(fx);
        const iy = Math.floor(fy);
        let tx = fx - ix;
        let ty = fy - iy;
        tx = tx * tx * (3 - 2 * tx);
        ty = ty * ty * (3 - 2 * ty);
        const a = lat[o];
        const x0 = ix % n;
        const x1 = (ix + 1) % n;
        const y0 = iy % n;
        const y1 = (iy + 1) % n;
        const v0 = a[y0 * n + x0] + (a[y0 * n + x1] - a[y0 * n + x0]) * tx;
        const v1 = a[y1 * n + x0] + (a[y1 * n + x1] - a[y1 * n + x0]) * tx;
        v += (v0 + (v1 - v0) * ty) * amp;
        norm += amp;
        amp *= 0.5;
      }
      const g = Math.round((v / norm) * 255);
      const k = (y * size + x) * 4;
      d[k] = d[k + 1] = d[k + 2] = g;
      d[k + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return c;
}

/** Tile a source canvas over a target rect with a given tile size in pixels. */
function tile(ctx: CanvasRenderingContext2D, src: HTMLCanvasElement, tw: number, th: number, ox = 0, oy = 0): void {
  const W = ctx.canvas.width;
  const H = ctx.canvas.height;
  for (let y = -((oy % th) + th) % th; y < H; y += th) {
    for (let x = -((ox % tw) + tw) % tw; x < W; x += tw) ctx.drawImage(src, x, y, tw, th);
  }
}

/** Converts a greyscale height canvas into a tangent-space normal map canvas. */
function heightToNormal(src: HTMLCanvasElement, strength: number, wrap: boolean): HTMLCanvasElement {
  const w = src.width;
  const h = src.height;
  const hd = src.getContext('2d', { willReadFrequently: true })!.getImageData(0, 0, w, h).data;
  const [c, ctx] = canvas(w, h);
  const img = ctx.createImageData(w, h);
  const d = img.data;
  // Heights as floats plus neighbour index tables (wrap or clamp), so the Sobel loop is branch-free.
  const hf = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) hf[i] = hd[i * 4] / 255;
  const xm = new Int32Array(w);
  const xp = new Int32Array(w);
  for (let x = 0; x < w; x++) {
    xm[x] = wrap ? (x - 1 + w) % w : Math.max(0, x - 1);
    xp[x] = wrap ? (x + 1) % w : Math.min(w - 1, x + 1);
  }
  for (let y = 0; y < h; y++) {
    const rm = (wrap ? (y - 1 + h) % h : Math.max(0, y - 1)) * w;
    const r0 = y * w;
    const rp = (wrap ? (y + 1) % h : Math.min(h - 1, y + 1)) * w;
    for (let x = 0; x < w; x++) {
      const a = xm[x];
      const b = xp[x];
      const dx = (hf[rm + b] + 2 * hf[r0 + b] + hf[rp + b] - hf[rm + a] - 2 * hf[r0 + a] - hf[rp + a]) * strength;
      // Canvas y grows downward while texture v grows upward (flipY), so invert dy.
      const dy = -(hf[rp + a] + 2 * hf[rp + x] + hf[rp + b] - hf[rm + a] - 2 * hf[rm + x] - hf[rm + b]) * strength;
      const inv = 1 / Math.sqrt(dx * dx + dy * dy + 1);
      const k = (r0 + x) * 4;
      d[k] = (-dx * inv * 0.5 + 0.5) * 255; // Uint8ClampedArray rounds on store
      d[k + 1] = (-dy * inv * 0.5 + 0.5) * 255;
      d[k + 2] = (inv * 0.5 + 0.5) * 255;
      d[k + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return c;
}

function tex(c: HTMLCanvasElement, srgb: boolean, repeat: boolean): THREE.CanvasTexture {
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  t.anisotropy = 8;
  t.generateMipmaps = true;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  if (repeat) t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.needsUpdate = true;
  return t;
}

/** Draws a bundle of thin vertical gradient runs (rust / grime bleeding downward). */
function streak(
  ctx: CanvasRenderingContext2D,
  r: () => number,
  x: number,
  y: number,
  len: number,
  width: number,
  rgb: string,
  alpha: number,
  lines: number,
): void {
  for (let i = 0; i < lines; i++) {
    const dx = (r() - 0.5) * width;
    const l = len * (0.25 + 0.75 * r() * r());
    const a = alpha * (0.35 + 0.65 * r());
    const lw = 0.6 + r() * Math.max(1, width * 0.18);
    const g = ctx.createLinearGradient(0, y, 0, y + l);
    g.addColorStop(0, `rgba(${rgb},${a})`);
    g.addColorStop(0.3 + r() * 0.3, `rgba(${rgb},${a * 0.55})`);
    g.addColorStop(1, `rgba(${rgb},0)`);
    ctx.strokeStyle = g;
    ctx.lineWidth = lw;
    ctx.beginPath();
    ctx.moveTo(x + dx, y);
    // slight wander as the water runs over the plating
    const wob = (r() - 0.5) * width * 0.4;
    ctx.quadraticCurveTo(x + dx + wob, y + l * 0.5, x + dx + wob * 0.5, y + l);
    ctx.stroke();
  }
}

function blob(ctx: CanvasRenderingContext2D, x: number, y: number, rx: number, ry: number, rgb: string, alpha: number): void {
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(1, ry / rx);
  const g = ctx.createRadialGradient(0, 0, 0, 0, 0, rx);
  g.addColorStop(0, `rgba(${rgb},${alpha})`);
  g.addColorStop(0.6, `rgba(${rgb},${alpha * 0.5})`);
  g.addColorStop(1, `rgba(${rgb},0)`);
  ctx.fillStyle = g;
  ctx.beginPath();
  ctx.arc(0, 0, rx, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

// ---------------------------------------------------------------------------------------
// Hull

interface HullFeature {
  kind: 'streak' | 'heavyStreak' | 'scrape' | 'rustScrape' | 'port' | 'scupper' | 'hawse' | 'chip' | 'strakeWear' | 'patch' | 'dent';
  side: number;
  z: number;
  y: number;
  a: number;
  b: number;
  seed: number;
}

export function makeHullTextures(inp: HullTexInput): MaterialMaps {
  const W = 4096; // drawing units; the canvas itself is rendered at RES x this (see draw())
  const H = 1024;
  const r = rng(91);
  const feats: HullFeature[] = [];
  const add = (f: Omit<HullFeature, 'seed'>): void => {
    feats.push({ ...f, seed: Math.floor(r() * 1e9) });
  };
  for (const side of [1, -1]) {
    for (const fp of inp.freeingPorts) add({ kind: 'port', side, z: fp.z, y: inp.deckAt(fp.z) + 0.03, a: fp.w, b: fp.h });
    for (const z of inp.scuppers) add({ kind: 'scupper', side, z, y: inp.deckAt(z) + 0.02, a: 0.07, b: 0.05 });
    add({ kind: 'hawse', side, z: inp.hawse.z, y: inp.hawse.y, a: 0.2, b: 0.16 });
    // random weep points: seams, pipe penetrations, fitting bolts
    for (let i = 0; i < 44; i++) {
      const z = -6.9 + r() * 13.0;
      add({ kind: 'streak', side, z, y: inp.sheerAt(z) - 0.05 - r() * 0.15, a: 0.6 + r() * 1.6, b: 0.04 + r() * 0.08 });
    }
    for (let i = 0; i < 30; i++) {
      const z = -6.8 + r() * 12.5;
      const y = 0.4 + r() * (inp.sheerAt(z) - 0.8);
      add({ kind: 'streak', side, z, y, a: 0.3 + r() * 1.0, b: 0.02 + r() * 0.05 });
    }
    // scrapes from fenders, pots, quay walls
    const nScr = side < 0 ? 60 : 35;
    for (let i = 0; i < nScr; i++) {
      let z: number;
      const pick = r();
      if (side < 0 && pick < 0.45) z = inp.haulerZ + (r() - 0.5) * 3.2;
      else if (pick < 0.75) z = inp.fenders[Math.floor(r() * inp.fenders.length)] + (r() - 0.5) * 1.4;
      else z = -6.8 + r() * 12.5;
      const y = 0.35 + r() * (inp.sheerAt(z) - 0.55);
      add({ kind: r() < 0.4 ? 'rustScrape' : 'scrape', side, z, y, a: 0.15 + r() * 0.7, b: (r() - 0.5) * 0.12 });
    }
    for (let i = 0; i < 160; i++) {
      const z = -6.9 + r() * 13.5;
      add({ kind: 'chip', side, z, y: -0.1 + r() * (inp.sheerAt(z) + 0.1), a: 0.01 + r() * 0.035, b: 0 });
    }
    // The rubbing strake (1.0 m below the sheer) takes every quay wall and pot: paint ground off
    // along it to bare and rusting steel, worst amidships and at the hauler.
    for (let i = 0; i < 70; i++) {
      const z = -6.9 + r() * 13.4;
      add({ kind: 'strakeWear', side, z, y: inp.sheerAt(z) - 1.0 + (r() - 0.5) * 0.22, a: 0.15 + r() * 0.9, b: r() });
    }
    // Rust runs from where the fender ropes chafe the cap rail and from fitting bolts at the sheer.
    for (const fz of inp.fenders) {
      add({ kind: 'heavyStreak', side, z: fz + (r() - 0.5) * 0.1, y: inp.sheerAt(fz) - 0.04, a: 1.2 + r() * 0.9, b: 0.08 + r() * 0.06 });
    }
    for (let i = 0; i < 10; i++) {
      const z = -6.8 + r() * 12.8;
      add({ kind: 'heavyStreak', side, z, y: inp.sheerAt(z) - 0.06, a: 0.8 + r() * 1.6, b: 0.05 + r() * 0.08 });
    }
    // Touch-up patches: rollered over rust in a slightly different black, gloss and age.
    for (let i = 0; i < 14; i++) {
      const z = -6.6 + r() * 12.6;
      add({ kind: 'patch', side, z, y: 0.45 + r() * (inp.sheerAt(z) - 0.9), a: 0.3 + r() * 1.1, b: 0.2 + r() * 0.5 });
    }
    // Dents: plating pushed in by quays, pots and the hauler (soft, 0.2-0.9 m across).
    for (let i = 0; i < 26; i++) {
      const pick = r();
      const z = pick < 0.35 ? inp.fenders[Math.floor(r() * inp.fenders.length)] + (r() - 0.5) * 1.6 : pick < 0.55 ? 4.0 + r() * 2.6 : -6.8 + r() * 12.5;
      add({ kind: 'dent', side, z, y: 0.2 + r() * (inp.sheerAt(z) - 0.5), a: 0.1 + r() * 0.35, b: 0.5 + r() * 0.5 });
    }
  }

  const sx = (side: number, z: number): number => hullU(side, z) * W;
  const sy = (y: number): number => (1 - hullV(y)) * H;
  const pxPerMz = W / 2 / (HULL_UV.zMax - HULL_UV.zMin);
  const pxPerMy = H / (HULL_UV.yMax - HULL_UV.yMin);

  const noiseA = noiseCanvas(512, 6, 6, 7);
  const noiseB = noiseCanvas(256, 16, 4, 8);

  type Pass = 'albedo' | 'orm' | 'height';
  const draw = (pass: Pass, scale: number): HTMLCanvasElement => {
    const [c, ctx] = canvas(W * scale, H * scale);
    ctx.scale(scale, scale);
    const yWL = sy(0.0);
    const yBoot = sy(0.24);
    const yFoul = sy(-0.22);
    // The boot-top was cut in by hand and has been rubbed, re-coated and fouled since: its edges
    // wander by a few cm and it is broken by worn patches and weed.
    const bootPath = (yTop: (x: number) => number, yBot: (x: number) => number): void => {
      ctx.beginPath();
      ctx.moveTo(0, yTop(0));
      for (let x = 0; x <= W; x += 16) ctx.lineTo(x, yTop(x));
      for (let x = W; x >= 0; x -= 16) ctx.lineTo(x, yBot(x));
      ctx.closePath();
    };
    const wav = (x: number, a: number, ph: number): number =>
      a * (Math.sin(x * 0.0031 + ph) * 0.5 + Math.sin(x * 0.0117 + ph * 2.3) * 0.3 + Math.sin(x * 0.041 + ph * 5.1) * 0.2);
    const bootTop = (x: number): number => sy(0.24 + wav(x, 0.07, 1.3));
    const bootBot = (x: number): number => sy(0.0 + wav(x, 0.045, 4.2));
    if (pass === 'albedo') {
      ctx.fillStyle = '#121a26';
      ctx.fillRect(0, 0, W, H);
      ctx.fillStyle = '#6e2318';
      ctx.fillRect(0, yWL, W, H - yWL);
      ctx.fillStyle = '#ada899'; // once white; now grey with grime
      bootPath(bootTop, bootBot);
      ctx.fill();
      // Antifouling showing through where the boot-top is worn thin.
      for (let i = 0; i < 160; i++) {
        const wr = rng(900 + i);
        const x = wr() * W;
        const pick = wr();
        blob(ctx, x, sy(0.02 + wr() * 0.22), 20 + wr() * 120, 5 + wr() * 14, pick < 0.35 ? '110,48,32' : pick < 0.7 ? '58,56,48' : '18,26,38', 0.6 + 0.4 * wr());
      }
      // Brown-green staining washed up over the boot-top from the waterline.
      for (let i = 0; i < 120; i++) {
        const wr = rng(5100 + i);
        const x = wr() * W;
        streak(ctx, wr, x, sy(0.0) + 2, -(0.1 + 0.25 * wr()) * pxPerMy, 10 + wr() * 40, wr() < 0.6 ? '70,72,40' : '96,60,30', 0.35 + 0.3 * wr(), 3);
      }
      // chalky, sun-faded paint and general mottling
      ctx.globalCompositeOperation = 'multiply';
      ctx.globalAlpha = 0.45;
      tile(ctx, noiseA, 700, 700);
      ctx.globalCompositeOperation = 'screen';
      ctx.globalAlpha = 0.1;
      tile(ctx, noiseB, 380, 260, 77, 31);
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = 'source-over';
      // slime / weed line along the waterline, patchy along the length
      const g = ctx.createLinearGradient(0, yBoot, 0, yFoul);
      g.addColorStop(0, 'rgba(60,70,40,0)');
      g.addColorStop(0.55, 'rgba(58,66,38,0.55)');
      g.addColorStop(0.8, 'rgba(48,52,30,0.6)');
      g.addColorStop(1, 'rgba(48,52,30,0)');
      ctx.fillStyle = g;
      ctx.fillRect(0, yBoot, W, yFoul - yBoot);
      for (let i = 0; i < 90; i++) {
        const wr = rng(1300 + i);
        blob(ctx, wr() * W, sy(-0.05 + wr() * 0.28), 30 + wr() * 160, 6 + wr() * 18, wr() < 0.6 ? '52,62,30' : '70,58,34', 0.35 + 0.4 * wr());
      }
      // Splash-zone grime: a brown-grey film over the lowest metre of topsides, thickest just
      // above the boot-top, broken up by the mottling.
      {
        const gz = ctx.createLinearGradient(0, sy(1.2), 0, sy(0.22));
        gz.addColorStop(0, 'rgba(70,62,50,0)');
        gz.addColorStop(0.6, 'rgba(70,62,50,0.22)');
        gz.addColorStop(1, 'rgba(78,66,48,0.45)');
        ctx.fillStyle = gz;
        ctx.globalCompositeOperation = 'source-over';
        ctx.fillRect(0, sy(1.2), W, sy(0.22) - sy(1.2));
        ctx.globalCompositeOperation = 'multiply';
        ctx.globalAlpha = 0.5;
        tile(ctx, noiseA, 300, 160, 31, 0);
        ctx.globalAlpha = 1;
        ctx.globalCompositeOperation = 'source-over';
      }
      // Deck run-off: faint grey-brown vertical washes down the whole topsides from the sheer.
      for (let i = 0; i < 220; i++) {
        const wr = rng(2100 + i);
        const z = -7.0 + wr() * 14.4;
        const sd = wr() < 0.5 ? 1 : -1;
        const pick = wr();
        streak(ctx, wr, sx(sd, z), sy(inp.sheerAt(z)) - 4, (0.6 + wr() * 2.0) * pxPerMy, 6 + wr() * 34, pick < 0.45 ? '78,70,60' : pick < 0.75 ? '96,54,26' : '120,122,118', 0.2 + 0.25 * wr(), 3);
      }
      // Dried salt: a chalky bloom on the upper topsides and the flare, where spray dries.
      {
        const gs = ctx.createLinearGradient(0, sy(3.3), 0, sy(1.4));
        gs.addColorStop(0, 'rgba(150,152,150,0.38)');
        gs.addColorStop(1, 'rgba(150,152,150,0)');
        ctx.globalCompositeOperation = 'screen';
        ctx.fillStyle = gs;
        ctx.fillRect(0, 0, W, sy(1.4));
        ctx.globalAlpha = 0.35;
        ctx.globalCompositeOperation = 'multiply';
        tile(ctx, noiseB, 220, 120, 5, 9);
        ctx.globalAlpha = 1;
        ctx.globalCompositeOperation = 'source-over';
      }
    } else if (pass === 'orm') {
      ctx.fillStyle = 'rgb(235,105,0)'; // wet glossy topsides
      ctx.fillRect(0, 0, W, H);
      ctx.fillStyle = 'rgb(170,165,0)'; // ablative antifouling: matte
      ctx.fillRect(0, yWL, W, H - yWL);
      ctx.fillStyle = 'rgb(235,95,0)';
      bootPath(bootTop, bootBot);
      ctx.fill();
      // Grime film in the splash zone and salt on the upper topsides: rougher, less gloss.
      {
        const gz = ctx.createLinearGradient(0, sy(1.2), 0, sy(0.22));
        gz.addColorStop(0, 'rgba(200,150,0,0)');
        gz.addColorStop(1, 'rgba(200,150,0,0.45)');
        ctx.fillStyle = gz;
        ctx.fillRect(0, sy(1.2), W, sy(0.22) - sy(1.2));
        const gs = ctx.createLinearGradient(0, sy(3.3), 0, sy(1.6));
        gs.addColorStop(0, 'rgba(170,170,0,0.4)');
        gs.addColorStop(1, 'rgba(170,170,0,0)');
        ctx.fillStyle = gs;
        ctx.fillRect(0, 0, W, sy(1.6));
      }
      ctx.globalAlpha = 0.45;
      ctx.globalCompositeOperation = 'overlay';
      tile(ctx, noiseA, 600, 600, 50, 0);
      tile(ctx, noiseB, 160, 110, 7, 3);
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = 'source-over';
      ctx.fillStyle = 'rgba(160,200,0,0.6)'; // slime band
      ctx.fillRect(0, sy(0.15), W, sy(-0.2) - sy(0.15));
    } else {
      ctx.fillStyle = 'rgb(128,128,128)';
      ctx.fillRect(0, 0, W, H);
      // "Hungry horse": plating sags between frames (0.5 m) and stringers.
      const rr = rng(5);
      const frames = 0.5;
      const stringers = [-1.2, -0.45, 0.35, 1.15, 1.95, 2.75, 3.5];
      for (const side of [1, -1]) {
        for (let z = -7.0; z < 7.4; z += frames) {
          for (let s = 0; s < stringers.length - 1; s++) {
            const y0 = stringers[s];
            const y1 = stringers[s + 1];
            const amp = (0.35 + rr() * 0.65) * (y0 > -0.5 ? 1 : 0.4);
            const cx = sx(side, z + frames * 0.5);
            const cy = sy((y0 + y1) * 0.5);
            const rx = frames * 0.55 * pxPerMz;
            const ry = (y1 - y0) * 0.55 * pxPerMy;
            ctx.save();
            ctx.translate(cx, cy);
            ctx.scale(1, ry / rx);
            const gg = ctx.createRadialGradient(0, 0, 0, 0, 0, rx);
            gg.addColorStop(0, `rgba(0,0,0,${0.22 * amp})`);
            gg.addColorStop(1, 'rgba(0,0,0,0)');
            ctx.fillStyle = gg;
            ctx.fillRect(-rx, -rx, rx * 2, rx * 2);
            ctx.restore();
          }
        }
      }
      // Plate seams: raised weld beads (a bright core with a ground-down shoulder each side), on
      // the strake seams and on butts staggered from strake to strake, as plated.
      const bead = (x0: number, y0: number, x1: number, y1: number): void => {
        ctx.strokeStyle = 'rgba(160,160,160,0.6)';
        ctx.lineWidth = 9;
        ctx.beginPath();
        ctx.moveTo(x0, y0);
        ctx.lineTo(x1, y1);
        ctx.stroke();
        ctx.strokeStyle = 'rgba(235,235,235,0.75)';
        ctx.lineWidth = 4;
        ctx.stroke();
      };
      const seams = [-1.2, -0.62, 0.62, 1.78, 2.75];
      for (const y of seams) {
        // seams follow the plating, not a ruler: a slight wander
        ctx.beginPath();
        for (let x = 0; x <= W; x += 64) {
          const yy = sy(y) + 2.5 * Math.sin(x * 0.004 + y * 3.0);
          if (x === 0) ctx.moveTo(x, yy);
          else ctx.lineTo(x, yy);
        }
        ctx.strokeStyle = 'rgba(160,160,160,0.6)';
        ctx.lineWidth = 9;
        ctx.stroke();
        ctx.strokeStyle = 'rgba(235,235,235,0.75)';
        ctx.lineWidth = 4;
        ctx.stroke();
      }
      const bands = [-1.8, ...seams, 3.4];
      for (const side of [1, -1]) {
        for (let b = 0; b < bands.length - 1; b++) {
          const stag = (b % 2) * 1.3 + rr() * 0.4;
          for (let z = -7.0 + stag; z < 7.4; z += 2.4 + rr() * 0.8) bead(sx(side, z), sy(bands[b + 1]), sx(side, z + (rr() - 0.5) * 0.02), sy(bands[b]));
        }
      }
      ctx.globalAlpha = 0.18;
      ctx.globalCompositeOperation = 'overlay';
      tile(ctx, noiseB, 90, 90);
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = 'source-over';
    }

    // Features
    for (const f of feats) {
      const fr = rng(f.seed);
      const x = sx(f.side, f.z);
      const y = sy(f.y);
      switch (f.kind) {
        case 'port': {
          const w = f.a * pxPerMz;
          const h = f.b * pxPerMy;
          if (pass === 'albedo') {
            streak(ctx, fr, x, y, 1.1 * pxPerMy, w * 1.1, '96,48,20', 0.55, 26);
            ctx.fillStyle = '#050505';
            ctx.fillRect(x - w / 2, y - h, w, h);
            ctx.strokeStyle = 'rgba(70,40,25,0.9)';
            ctx.lineWidth = 3;
            ctx.strokeRect(x - w / 2, y - h, w, h);
          } else if (pass === 'orm') {
            streak(ctx, fr, x, y, 1.1 * pxPerMy, w * 1.1, '150,200,0', 0.5, 20);
            ctx.fillStyle = 'rgb(60,230,0)';
            ctx.fillRect(x - w / 2, y - h, w, h);
          } else {
            ctx.fillStyle = 'rgb(40,40,40)';
            ctx.fillRect(x - w / 2, y - h, w, h);
          }
          break;
        }
        case 'scupper': {
          const w = f.a * pxPerMz;
          if (pass === 'albedo') {
            streak(ctx, fr, x, y, 1.4 * pxPerMy, w * 2.2, '110,52,18', 0.7, 22);
            ctx.fillStyle = '#060606';
            ctx.beginPath();
            ctx.ellipse(x, y - 4, w * 0.5, f.b * pxPerMy * 0.5, 0, 0, Math.PI * 2);
            ctx.fill();
          } else if (pass === 'orm') {
            streak(ctx, fr, x, y, 1.4 * pxPerMy, w * 2.2, '140,210,0', 0.5, 16);
          } else {
            ctx.fillStyle = 'rgb(60,60,60)';
            ctx.beginPath();
            ctx.ellipse(x, y - 4, w * 0.5, f.b * pxPerMy * 0.5, 0, 0, Math.PI * 2);
            ctx.fill();
          }
          break;
        }
        case 'hawse': {
          const rx = f.a * pxPerMz;
          const ry = f.b * pxPerMy;
          if (pass === 'albedo') {
            streak(ctx, fr, x, y, 2.4 * pxPerMy, rx * 2.2, '104,50,18', 0.8, 60);
            ctx.fillStyle = '#2a1c14';
            ctx.beginPath();
            ctx.ellipse(x, y, rx * 1.25, ry * 1.25, 0, 0, Math.PI * 2);
            ctx.fill();
            ctx.fillStyle = '#040404';
            ctx.beginPath();
            ctx.ellipse(x, y, rx, ry, 0, 0, Math.PI * 2);
            ctx.fill();
          } else if (pass === 'orm') {
            streak(ctx, fr, x, y, 2.4 * pxPerMy, rx * 2.2, '140,210,0', 0.6, 30);
          } else {
            ctx.fillStyle = 'rgb(200,200,200)';
            ctx.beginPath();
            ctx.ellipse(x, y, rx * 1.25, ry * 1.25, 0, 0, Math.PI * 2);
            ctx.fill();
            ctx.fillStyle = 'rgb(20,20,20)';
            ctx.beginPath();
            ctx.ellipse(x, y, rx, ry, 0, 0, Math.PI * 2);
            ctx.fill();
          }
          break;
        }
        case 'streak':
        case 'heavyStreak': {
          const len = f.a * pxPerMy;
          const w = f.b * pxPerMz;
          if (pass === 'albedo') {
            const heavy = f.kind === 'heavyStreak';
            streak(ctx, fr, x, y, len, w, fr() < 0.7 || heavy ? '104,50,18' : '60,40,28', heavy ? 0.8 : 0.6, (heavy ? 18 : 10) + Math.floor(fr() * 10));
            if (heavy) streak(ctx, fr, x, y, len * 0.6, w * 0.4, '140,70,26', 0.6, 5);
            blob(ctx, x, y, w * 0.8, w * 0.6, '90,40,15', 0.7);
          } else if (pass === 'orm') streak(ctx, fr, x, y, len, w, '150,190,0', 0.4, 8);
          break;
        }
        case 'scrape':
        case 'rustScrape': {
          const len = f.a * pxPerMz;
          const ang = f.b;
          ctx.save();
          ctx.translate(x, y);
          ctx.rotate(ang);
          ctx.filter = 'blur(1.5px)';
          const n = 2 + Math.floor(fr() * 3);
          for (let i = 0; i < n; i++) {
            const oy = (fr() - 0.5) * 10;
            const l = len * (0.4 + fr() * 0.6);
            const lw = 1.5 + fr() * 4;
            if (pass === 'albedo') {
              ctx.strokeStyle = f.kind === 'scrape' ? `rgba(58,62,66,${0.2 + fr() * 0.25})` : `rgba(100,50,22,${0.3 + fr() * 0.35})`;
            } else if (pass === 'orm') {
              ctx.strokeStyle = f.kind === 'scrape' ? 'rgba(200,150,0,0.6)' : 'rgba(120,200,0,0.7)';
            } else ctx.strokeStyle = 'rgba(70,70,70,0.5)';
            ctx.lineWidth = lw;
            ctx.beginPath();
            ctx.moveTo(-l * 0.5, oy);
            ctx.lineTo(l * 0.5, oy + (fr() - 0.5) * 4);
            ctx.stroke();
          }
          ctx.filter = 'none';
          ctx.restore();
          break;
        }
        case 'strakeWear': {
          // Ground-off paint along the strake: bare steel scuffs, rust in the deeper gouges, and a
          // short rust run below each.
          const len = f.a * pxPerMz;
          const hh = (0.03 + 0.06 * fr()) * pxPerMy;
          const rust = f.b < 0.55;
          if (pass === 'albedo') {
            if (rust) {
              ctx.fillStyle = `rgba(104,52,22,${0.55 + 0.35 * fr()})`;
              ctx.beginPath();
              ctx.ellipse(x, y, len * 0.5, hh, (fr() - 0.5) * 0.04, 0, Math.PI * 2);
              ctx.fill();
              streak(ctx, fr, x, y + hh * 0.5, (0.2 + 0.6 * fr()) * pxPerMy, len * 0.6, '104,50,18', 0.5, 6);
            } else {
              // bright metal only in fine scratches; mostly dull grey primer showing through
              for (let k = 0; k < 5; k++) {
                ctx.strokeStyle = k === 0 ? `rgba(64,66,68,${0.5 + 0.3 * fr()})` : `rgba(48,50,52,${0.3 + 0.3 * fr()})`;
                ctx.lineWidth = 1 + fr() * 3;
                const oy = (fr() - 0.5) * hh * 2;
                ctx.beginPath();
                ctx.moveTo(x - len * 0.5 * (0.5 + 0.5 * fr()), y + oy);
                ctx.lineTo(x + len * 0.5 * (0.5 + 0.5 * fr()), y + oy + (fr() - 0.5) * 4);
                ctx.stroke();
              }
            }
          } else if (pass === 'orm') {
            ctx.fillStyle = rust ? 'rgba(90,215,0,0.8)' : 'rgba(150,120,0,0.7)';
            ctx.beginPath();
            ctx.ellipse(x, y, len * 0.5, hh, 0, 0, Math.PI * 2);
            ctx.fill();
          } else {
            ctx.fillStyle = 'rgba(80,80,80,0.6)';
            ctx.beginPath();
            ctx.ellipse(x, y, len * 0.5, hh * 0.8, 0, 0, Math.PI * 2);
            ctx.fill();
          }
          break;
        }
        case 'patch': {
          const w = f.a * pxPerMz;
          const h = f.b * pxPerMy;
          ctx.save();
          ctx.translate(x, y);
          ctx.rotate((fr() - 0.5) * 0.06);
          ctx.filter = 'blur(2px)';
          if (pass === 'albedo') ctx.fillStyle = fr() < 0.5 ? 'rgba(10,12,16,0.75)' : 'rgba(32,38,46,0.55)';
          else if (pass === 'orm') ctx.fillStyle = fr() < 0.5 ? 'rgba(255,70,0,0.7)' : 'rgba(200,140,0,0.6)';
          else ctx.fillStyle = 'rgba(140,140,140,0.5)';
          ctx.fillRect(-w / 2, -h / 2, w, h);
          ctx.filter = 'none';
          ctx.restore();
          break;
        }
        case 'dent': {
          if (pass === 'height') {
            const rx = f.a * pxPerMz * 1.6;
            const ry = f.a * pxPerMy * (0.7 + 0.6 * fr());
            ctx.save();
            ctx.translate(x, y);
            ctx.scale(1, ry / rx);
            const gg = ctx.createRadialGradient(0, 0, 0, 0, 0, rx);
            gg.addColorStop(0, `rgba(0,0,0,${0.35 * f.b})`);
            gg.addColorStop(0.7, `rgba(0,0,0,${0.12 * f.b})`);
            gg.addColorStop(1, 'rgba(0,0,0,0)');
            ctx.fillStyle = gg;
            ctx.fillRect(-rx, -rx, rx * 2, rx * 2);
            ctx.restore();
          } else if (pass === 'albedo' && fr() < 0.5) {
            // paint cracked at the bottom of the dent
            blob(ctx, x, y, f.a * pxPerMz * 0.3, f.a * pxPerMy * 0.15, '96,50,24', 0.5);
          }
          break;
        }
        case 'chip': {
          const rad = f.a * pxPerMz;
          if (pass === 'albedo') blob(ctx, x, y, rad, rad * (0.5 + fr()), fr() < 0.5 ? '120,58,24' : '70,66,60', 0.85);
          else if (pass === 'orm') blob(ctx, x, y, rad, rad, '120,210,0', 0.8);
          else blob(ctx, x, y, rad, rad, '60,60,60', 0.6);
          break;
        }
      }
    }

    if (pass === 'albedo') {
      // Registration and name, slightly weathered.
      const hPx = 0.36 * pxPerMy;
      const aspect = pxPerMz / pxPerMy;
      for (const side of [1, -1]) {
        ctx.save();
        ctx.fillStyle = '#d8d4c8';
        ctx.font = `bold ${hPx}px "Arial Narrow", Arial, sans-serif`;
        ctx.textBaseline = 'alphabetic';
        const regZ = 4.65;
        const xx = sx(side, regZ);
        ctx.translate(xx, sy(1.55));
        ctx.scale(aspect, 1);
        ctx.textAlign = 'center';
        ctx.fillText(inp.reg, 0, 0);
        ctx.restore();
        ctx.save();
        ctx.fillStyle = '#d8d4c8';
        const nh = 0.2 * pxPerMy;
        ctx.font = `bold ${nh}px Georgia, serif`;
        ctx.translate(sx(side, 3.3), sy(2.25));
        ctx.scale(aspect, 1);
        ctx.textAlign = 'center';
        ctx.fillText(inp.name, 0, 0);
        ctx.restore();
        // draft marks at stem and stern
        ctx.save();
        ctx.fillStyle = '#d0ccc0';
        const dh = 0.1 * pxPerMy;
        ctx.font = `bold ${dh}px Arial, sans-serif`;
        ctx.textAlign = 'center';
        for (const [z, ys] of [[6.05, [-0.4, -0.2, 0.0, 0.2]], [-6.85, [-0.2, 0.0, 0.2]]] as [number, number[]][]) {
          for (const yy of ys) {
            ctx.save();
            ctx.translate(sx(side, z), sy(yy));
            ctx.scale(aspect, 1);
            ctx.fillText(String(Math.round((yy + 1.6) * 10)), 0, 0);
            ctx.restore();
          }
        }
        ctx.restore();
      }
    }
    return c;
  };

  const albedo = draw('albedo', 0.5); // 2048x512: ~1.5 cm per texel, what the 72 mm close-up resolves
  const orm = draw('orm', 0.35);
  const height = draw('height', 0.35);
  const normal = heightToNormal(height, 1.12, false); // 1.6 at the old 0.5 height scale
  return { map: tex(albedo, true, false), orm: tex(orm, false, false), normal: tex(normal, false, false) };
}

// ---------------------------------------------------------------------------------------
// Tileable materials: superstructure paint, inner bulwarks, deck

/** Dirty white marine paint with grime runs and rust weeps. Tile covers `span` metres. */
export function makePaintTextures(seed: number, rustiness: number): MaterialMaps {
  const S = 1024;
  const r = rng(seed);
  const noiseA = noiseCanvas(256, 4, 5, seed + 1);
  const noiseB = noiseCanvas(256, 16, 3, seed + 2);
  const feats: { x: number; y: number; len: number; w: number; rust: boolean; s: number }[] = [];
  for (let i = 0; i < 70; i++) {
    feats.push({ x: r() * S, y: r() * S * 0.9, len: (0.1 + r() * 0.6) * S, w: 4 + r() * 22, rust: r() < rustiness, s: Math.floor(r() * 1e9) });
  }
  const chips: { x: number; y: number; rad: number }[] = [];
  for (let i = 0; i < 260 * rustiness; i++) chips.push({ x: r() * S, y: r() * S, rad: 1 + r() * r() * 9 });

  const draw = (pass: 'albedo' | 'orm' | 'height'): HTMLCanvasElement => {
    const [c, ctx] = canvas(S, S);
    if (pass === 'albedo') {
      ctx.fillStyle = '#e2ddd0';
      ctx.fillRect(0, 0, S, S);
      ctx.globalCompositeOperation = 'multiply';
      ctx.globalAlpha = 0.14;
      tile(ctx, noiseA, S, S);
      ctx.globalAlpha = 0.04;
      tile(ctx, noiseB, 512, 512);
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = 'source-over';
    } else if (pass === 'orm') {
      ctx.fillStyle = 'rgb(240,120,0)';
      ctx.fillRect(0, 0, S, S);
      ctx.globalAlpha = 0.3;
      ctx.globalCompositeOperation = 'overlay';
      tile(ctx, noiseA, S, S);
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = 'source-over';
    } else {
      ctx.fillStyle = 'rgb(128,128,128)';
      ctx.fillRect(0, 0, S, S);
      ctx.globalAlpha = 0.35;
      ctx.globalCompositeOperation = 'overlay';
      tile(ctx, noiseA, S, S);
      ctx.globalAlpha = 0.05;
      tile(ctx, noiseB, 256, 256);
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = 'source-over';
    }
    for (const f of feats) {
      for (const ox of [-S, 0, S]) {
        for (const oy of [-S, 0]) {
          const x = f.x + ox;
          const y = f.y + oy;
          if (x < -60 || x > S + 60 || y > S + 10 || y + f.len < 0) continue;
          const fr2 = rng(f.s);
          if (pass === 'albedo') {
            if (f.rust) {
              streak(ctx, fr2, x, y, f.len, f.w, '112,52,18', 0.5, 14);
              blob(ctx, x, y, f.w * 0.5, f.w * 0.35, '95,42,14', 0.8);
            } else streak(ctx, fr2, x, y, f.len, f.w * 2, '70,66,58', 0.16, 10);
          } else if (pass === 'orm') {
            streak(ctx, fr2, x, y, f.len, f.w, f.rust ? '160,190,0' : '230,150,0', 0.4, 8);
          } else if (f.rust) blob(ctx, x, y, f.w * 0.5, f.w * 0.35, '90,90,90', 0.6);
        }
      }
    }
    for (const ch of chips) {
      if (pass === 'albedo') blob(ctx, ch.x, ch.y, ch.rad, ch.rad * 0.8, '105,55,25', 0.9);
      else if (pass === 'orm') blob(ctx, ch.x, ch.y, ch.rad, ch.rad, '130,210,0', 0.8);
      else blob(ctx, ch.x, ch.y, ch.rad * 1.3, ch.rad, '200,200,200', 0.6);
    }
    return c;
  };
  const albedo = draw('albedo');
  const orm = draw('orm');
  const normal = heightToNormal(draw('height'), 1.2, true);
  return { map: tex(albedo, true, true), orm: tex(orm, false, true), normal: tex(normal, false, true) };
}

/** Painted steel deck: worn grey-green paint, non-skid, welds, rust and standing water. Tile = 4 m. */
export function makeDeckTextures(): MaterialMaps {
  const S = 1024;
  const px = S / 4; // pixels per metre
  const r = rng(404);
  const noiseA = noiseCanvas(256, 4, 5, 41);
  const noiseB = noiseCanvas(256, 32, 2, 42);
  const noiseC = noiseCanvas(256, 8, 4, 43);
  const rust: { x: number; y: number; rx: number; ry: number }[] = [];
  for (let i = 0; i < 40; i++) rust.push({ x: r() * S, y: r() * S, rx: 4 + r() * r() * 70, ry: 4 + r() * r() * 50 });
  const draw = (pass: 'albedo' | 'orm' | 'height'): HTMLCanvasElement => {
    const [c, ctx] = canvas(S, S);
    if (pass === 'albedo') {
      ctx.fillStyle = '#5b625a';
      ctx.fillRect(0, 0, S, S);
      ctx.globalCompositeOperation = 'multiply';
      ctx.globalAlpha = 0.55;
      tile(ctx, noiseA, S, S);
      ctx.globalAlpha = 0.3;
      tile(ctx, noiseB, 128, 128);
      ctx.globalCompositeOperation = 'screen';
      ctx.globalAlpha = 0.12;
      tile(ctx, noiseC, 512, 512);
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = 'source-over';
    } else if (pass === 'orm') {
      ctx.fillStyle = 'rgb(140,170,0)';
      ctx.fillRect(0, 0, S, S);
      // puddles: low-lying areas hold water (glossy)
      ctx.globalCompositeOperation = 'source-over';
      const [pc, pctx] = canvas(256, 256);
      const pd = noiseA.getContext('2d')!.getImageData(0, 0, 256, 256).data;
      const img = pctx.createImageData(256, 256);
      for (let i = 0; i < 256 * 256; i++) {
        const v = pd[i * 4] / 255;
        const wet = Math.min(1, Math.max(0, (0.47 - v) * 8));
        img.data[i * 4] = 255;
        img.data[i * 4 + 1] = 25;
        img.data[i * 4 + 2] = 0;
        img.data[i * 4 + 3] = Math.round(wet * 255);
      }
      pctx.putImageData(img, 0, 0);
      tile(ctx, pc, S, S);
    } else {
      ctx.fillStyle = 'rgb(128,128,128)';
      ctx.fillRect(0, 0, S, S);
      ctx.globalAlpha = 0.6;
      ctx.globalCompositeOperation = 'overlay';
      tile(ctx, noiseB, 64, 64); // non-skid grit
      ctx.globalAlpha = 0.5;
      tile(ctx, noiseA, S, S);
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = 'source-over';
      // weld seams: plates 2 m x 1.33 m in the tile
      ctx.strokeStyle = 'rgba(230,230,230,0.9)';
      ctx.lineWidth = 3;
      for (const x of [0, 2 * px]) {
        ctx.beginPath();
        ctx.moveTo(x + 1, 0);
        ctx.lineTo(x + 1, S);
        ctx.stroke();
      }
      for (const y of [0, (4 / 3) * px, (8 / 3) * px]) {
        ctx.beginPath();
        ctx.moveTo(0, y + 1);
        ctx.lineTo(S, y + 1);
        ctx.stroke();
      }
    }
    if (pass === 'albedo') {
      ctx.strokeStyle = 'rgba(40,38,34,0.6)';
      ctx.lineWidth = 3;
      for (const x of [0, 2 * px]) {
        ctx.beginPath();
        ctx.moveTo(x + 1, 0);
        ctx.lineTo(x + 1, S);
        ctx.stroke();
      }
      for (const y of [0, (4 / 3) * px, (8 / 3) * px]) {
        ctx.beginPath();
        ctx.moveTo(0, y + 1);
        ctx.lineTo(S, y + 1);
        ctx.stroke();
      }
    }
    for (const b of rust) {
      for (const ox of [-S, 0, S]) {
        for (const oy of [-S, 0, S]) {
          const x = b.x + ox;
          const y = b.y + oy;
          if (x < -100 || x > S + 100 || y < -100 || y > S + 100) continue;
          if (pass === 'albedo') {
            blob(ctx, x, y, b.rx * 1.6, b.ry * 1.6, '78,50,30', 0.5);
            blob(ctx, x, y, b.rx, b.ry, '112,54,22', 0.85);
          } else if (pass === 'orm') blob(ctx, x, y, b.rx, b.ry, '90,220,0', 0.8);
          else blob(ctx, x, y, b.rx, b.ry, '100,100,100', 0.6);
        }
      }
    }
    return c;
  };
  const albedo = draw('albedo');
  const orm = draw('orm');
  const normal = heightToNormal(draw('height'), 2.0, true);
  return { map: tex(albedo, true, true), orm: tex(orm, false, true), normal: tex(normal, false, true) };
}

/**
 * Wheelhouse electronics at night (4 panels side by side, u 0..0.25, ..): a chart plotter (night
 * palette: black water, dim red contours, amber coast, own track), a radar in amber night mode (rings, heading
 * line, sea clutter), an echo sounder and a dimmed instrument panel. Used as the emissive face of
 * the screens inside the wheelhouse, which are the room's only light.
 */
export function makeWindowGlowTexture(): THREE.CanvasTexture {
  const W = 1024;
  const H = 256;
  const [c, ctx] = canvas(W, H);
  const r = rng(77);
  ctx.fillStyle = 'rgb(4,4,5)';
  ctx.fillRect(0, 0, W, H);
  // 0: chart plotter in night mode (black water, dim red/amber chart lines, no white anywhere)
  {
    const x0 = 0;
    ctx.fillStyle = 'rgb(6,3,2)';
    ctx.fillRect(x0 + 8, 8, 240, 240);
    // depth contours: thin dim-red wiggles
    ctx.strokeStyle = 'rgb(58,14,6)';
    ctx.lineWidth = 1.2;
    for (let i = 0; i < 7; i++) {
      ctx.beginPath();
      const yy = 60 + i * 26 + r() * 10;
      ctx.moveTo(x0 + 8, yy);
      for (let x = 0; x <= 240; x += 12) ctx.lineTo(x0 + 8 + x, yy + 9 * Math.sin(x * 0.03 + i * 1.3) + 5 * Math.sin(x * 0.09 + i));
      ctx.stroke();
    }
    // land: dark amber fill, brighter coastline
    ctx.fillStyle = 'rgb(34,18,6)';
    ctx.strokeStyle = 'rgb(110,52,10)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(x0 + 8, 8);
    ctx.lineTo(x0 + 150, 8);
    ctx.quadraticCurveTo(x0 + 110, 60, x0 + 60, 70);
    ctx.quadraticCurveTo(x0 + 30, 90, x0 + 8, 130);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    // own track and vessel
    ctx.strokeStyle = 'rgb(150,40,14)';
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.moveTo(x0 + 220, 230);
    ctx.quadraticCurveTo(x0 + 170, 170, x0 + 128, 128);
    ctx.stroke();
    ctx.fillStyle = 'rgb(170,70,16)';
    ctx.fillRect(x0 + 124, 124, 8, 8);
    // data bar: dim amber text blocks on black
    ctx.fillStyle = 'rgb(20,9,3)';
    ctx.fillRect(x0 + 8, 8, 240, 18);
    ctx.fillStyle = 'rgb(96,44,10)';
    for (let i = 0; i < 6; i++) ctx.fillRect(x0 + 14 + i * 38, 12, 22 + r() * 8, 9);
  }
  // 1: radar, amber night mode
  {
    const cx = 256 + 128;
    const cy = 128;
    ctx.fillStyle = 'rgb(10,6,2)';
    ctx.fillRect(256 + 8, 8, 240, 240);
    ctx.strokeStyle = 'rgb(120,64,12)';
    ctx.lineWidth = 1.5;
    for (const rr of [36, 72, 108]) {
      ctx.beginPath();
      ctx.arc(cx, cy, rr, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(cx, cy - 112);
    ctx.stroke();
    ctx.fillStyle = 'rgb(170,96,20)';
    for (let i = 0; i < 260; i++) {
      const a = r() * Math.PI * 2;
      const rr = Math.pow(r(), 1.6) * 60;
      ctx.fillRect(cx + Math.cos(a) * rr, cy + Math.sin(a) * rr, 2, 2);
    }
    for (let i = 0; i < 6; i++) ctx.fillRect(cx - 100 + r() * 200, cy - 100 + r() * 200, 4, 3);
  }
  // 2: echo sounder (seabed trace scrolling)
  {
    const x0 = 512;
    ctx.fillStyle = 'rgb(4,6,14)';
    ctx.fillRect(x0 + 8, 8, 240, 240);
    for (let x = 0; x < 240; x += 2) {
      const y = 170 + 25 * Math.sin(x * 0.03) + 8 * Math.sin(x * 0.11);
      ctx.fillStyle = 'rgb(150,40,20)';
      ctx.fillRect(x0 + 8 + x, y, 2, 6);
      ctx.fillStyle = 'rgb(140,120,30)';
      ctx.fillRect(x0 + 8 + x, y + 6, 2, 20);
      ctx.fillStyle = 'rgb(12,20,42)';
      ctx.fillRect(x0 + 8 + x, y + 26, 2, 248 - y - 26);
    }
  }
  // 3: instrument panel: dim backlit dials and a few LEDs
  {
    const x0 = 768;
    ctx.fillStyle = 'rgb(6,6,6)';
    ctx.fillRect(x0, 0, 256, H);
    for (let i = 0; i < 3; i++) {
      ctx.fillStyle = 'rgb(60,40,22)';
      ctx.beginPath();
      ctx.arc(x0 + 48 + i * 80, 90, 30, 0, Math.PI * 2);
      ctx.fill();
    }
    for (let i = 0; i < 6; i++) {
      ctx.fillStyle = ['rgb(255,40,20)', 'rgb(40,255,80)', 'rgb(255,170,40)'][Math.floor(r() * 3)];
      ctx.fillRect(x0 + 20 + r() * 210, 170 + r() * 60, 5, 5);
    }
  }
  return tex(c, true, false);
}

/**
 * Wet glass: rain and spray beaded on the wheelhouse windows. Returns a tangent-space normal map
 * of hemispherical drops (static), a roughness map (rougher, salt-crusted around the drops) and a
 * separate normal map of runnels that all run along one slant, so scrolling it along that slant
 * moves beads down fixed paths.
 */
export function makeGlassRainTextures(): { drops: THREE.CanvasTexture; rough: THREE.CanvasTexture; runnels: THREE.CanvasTexture; slant: number } {
  const S = 512;
  const r = rng(4242);
  const [hc, hctx] = canvas(S, S);
  const [rc, rctx] = canvas(S, S);
  hctx.fillStyle = 'rgb(128,128,128)';
  hctx.fillRect(0, 0, S, S);
  rctx.fillStyle = 'rgb(0,10,0)'; // G = roughness (~0.04)
  rctx.fillRect(0, 0, S, S);
  const dropAt = (x: number, y: number, rad: number, h: number): void => {
    for (const ox of [-S, 0, S]) {
      for (const oy of [-S, 0, S]) {
        const px = x + ox;
        const py = y + oy;
        if (px < -rad || px > S + rad || py < -rad || py > S + rad) continue;
        const g = hctx.createRadialGradient(px, py, 0, px, py, rad);
        g.addColorStop(0, `rgba(255,255,255,${h})`);
        g.addColorStop(0.55, `rgba(255,255,255,${h * 0.7})`);
        g.addColorStop(1, 'rgba(255,255,255,0)');
        hctx.fillStyle = g;
        hctx.beginPath();
        hctx.arc(px, py, rad, 0, Math.PI * 2);
        hctx.fill();
        rctx.fillStyle = 'rgba(0,32,0,0.8)';
        rctx.beginPath();
        rctx.arc(px, py, rad * 1.3, 0, Math.PI * 2);
        rctx.fill();
      }
    }
  };
  for (let i = 0; i < 450; i++) {
    const rad = 1 + 3 * Math.pow(r(), 2.2);
    dropAt(r() * S, r() * S, rad * 1.6, 0.6 + 0.4 * r());
  }
  // A salt haze: faint mottled roughness everywhere.
  rctx.globalAlpha = 0.25;
  for (let i = 0; i < 80; i++) {
    rctx.fillStyle = 'rgb(0,40,0)';
    rctx.beginPath();
    rctx.arc(r() * S, r() * S, 10 + 30 * r(), 0, Math.PI * 2);
    rctx.fill();
  }
  rctx.globalAlpha = 1;
  const drops = tex(heightToNormal(hc, 3.0, true), false, true);
  const rough = tex(rc, false, true);

  // Runnels along one slant (radians from vertical), beaded, wrapping vertically.
  const slant = 0.3;
  const [uc, uctx] = canvas(S, S);
  uctx.fillStyle = 'rgb(128,128,128)';
  uctx.fillRect(0, 0, S, S);
  const sx = Math.sin(slant);
  const sy = Math.cos(slant);
  for (let i = 0; i < 40; i++) {
    const x0 = r() * S;
    const y0 = r() * S;
    const len = 40 + 180 * r();
    const w = 1.0 + 0.8 * r();
    for (let t = 0; t < len; t += 1.5) {
      const bead = 1 + 0.9 * Math.max(0, Math.sin(t * 0.09 + i * 1.7)) ** 6;
      const x = x0 + sx * t + 1.5 * Math.sin(t * 0.05 + i);
      const y = y0 + sy * t;
      const rad = w * bead;
      for (const ox of [-S, 0, S]) {
        for (const oy of [-S, 0, S]) {
          if (x + ox < -8 || x + ox > S + 8 || y + oy < -8 || y + oy > S + 8) continue;
          const g = uctx.createRadialGradient(x + ox, y + oy, 0, x + ox, y + oy, rad * 1.5);
          g.addColorStop(0, 'rgba(255,255,255,0.35)');
          g.addColorStop(1, 'rgba(255,255,255,0)');
          uctx.fillStyle = g;
          uctx.fillRect(x + ox - rad * 1.5, y + oy - rad * 1.5, rad * 3, rad * 3);
        }
      }
    }
  }
  const runnels = tex(heightToNormal(uc, 4.0, true), false, true);
  return { drops, rough, runnels, slant };
}

/**
 * Transom plating: dark navy topsides with the name and port of registry, white boot-top and
 * antifouling below the waterline, and rust / grime weeping from the deck drains and fittings.
 * UV: u 0..1 across the transom (x from -halfBeam to +halfBeam, seen from astern), v 0..1 from
 * yBottom to yTop. `drains` are x positions (m) of outlets at drainY.
 */
export function makeTransomTextures(d: { halfBeam: number; yBottom: number; yTop: number; drains: number[]; drainY: number; name: string; port: string }): MaterialMaps {
  const W = 1024;
  const H = Math.round((W * (d.yTop - d.yBottom)) / (2 * d.halfBeam));
  const px = (x: number): number => ((x + d.halfBeam) / (2 * d.halfBeam)) * W;
  const py = (y: number): number => (1 - (y - d.yBottom) / (d.yTop - d.yBottom)) * H;
  const ppm = W / (2 * d.halfBeam);
  const noiseA = noiseCanvas(512, 6, 6, 17);
  type Pass = 'albedo' | 'orm' | 'height';
  const draw = (pass: Pass): HTMLCanvasElement => {
    const r = rng(311);
    const [c, ctx] = canvas(W, H);
    const yWL = py(0);
    const yBoot = py(0.24);
    if (pass === 'albedo') {
      ctx.fillStyle = '#121a26';
      ctx.fillRect(0, 0, W, H);
      ctx.fillStyle = '#c9c4b6';
      ctx.fillRect(0, yBoot, W, yWL - yBoot);
      ctx.fillStyle = '#6e2318';
      ctx.fillRect(0, yWL, W, H - yWL);
      ctx.globalCompositeOperation = 'multiply';
      ctx.globalAlpha = 0.5;
      tile(ctx, noiseA, 300, 300);
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = 'source-over';
      // name and port, weathered white
      ctx.fillStyle = 'rgba(205,200,185,0.85)';
      ctx.textAlign = 'center';
      ctx.font = `bold ${Math.round(0.26 * ppm)}px Arial, Helvetica, sans-serif`;
      ctx.fillText(d.name, W / 2, py(d.drainY + 0.55));
      ctx.font = `bold ${Math.round(0.15 * ppm)}px Arial, Helvetica, sans-serif`;
      ctx.fillText(d.port, W / 2, py(d.drainY + 0.3));
      // chipped lettering: knock holes out with the base colour
      for (let i = 0; i < 160; i++) {
        ctx.fillStyle = `rgba(18,26,38,${0.5 + 0.5 * r()})`;
        ctx.fillRect(W * 0.25 + r() * W * 0.5, py(d.drainY + 0.75) + r() * 0.5 * ppm, 1 + r() * 4, 1 + r() * 3);
      }
    } else if (pass === 'orm') {
      ctx.fillStyle = 'rgb(235,110,0)';
      ctx.fillRect(0, 0, W, H);
      ctx.fillStyle = 'rgb(170,165,0)';
      ctx.fillRect(0, yWL, W, H - yWL);
      ctx.globalAlpha = 0.35;
      ctx.globalCompositeOperation = 'overlay';
      tile(ctx, noiseA, 260, 260, 40, 0);
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = 'source-over';
    } else {
      ctx.fillStyle = 'rgb(128,128,128)';
      ctx.fillRect(0, 0, W, H);
      // vertical stiffeners behind the plate show as faint ridges (hungry horse)
      for (let x = -d.halfBeam + 0.45; x < d.halfBeam; x += 0.6) {
        const g = ctx.createLinearGradient(px(x) - 0.25 * ppm, 0, px(x) + 0.25 * ppm, 0);
        g.addColorStop(0, 'rgba(110,110,110,0)');
        g.addColorStop(0.5, 'rgba(160,160,160,0.6)');
        g.addColorStop(1, 'rgba(110,110,110,0)');
        ctx.fillStyle = g;
        ctx.fillRect(px(x) - 0.25 * ppm, 0, 0.5 * ppm, yWL);
      }
      ctx.globalAlpha = 0.3;
      tile(ctx, noiseA, 200, 200, 13, 7);
      ctx.globalAlpha = 1;
    }
    // drain outlets with rust and grime weeping down the plate
    for (const x of d.drains) {
      const y = py(d.drainY);
      const len = (d.drainY + 0.1) * ppm;
      if (pass === 'albedo') {
        streak(ctx, r, px(x), y, len, 0.16 * ppm, '120,62,26', 0.75, 14);
        streak(ctx, r, px(x), y, len * 0.7, 0.08 * ppm, '150,80,30', 0.6, 6);
        ctx.fillStyle = 'rgb(5,5,6)';
        ctx.beginPath();
        ctx.ellipse(px(x), y, 0.05 * ppm, 0.035 * ppm, 0, 0, Math.PI * 2);
        ctx.fill();
      } else if (pass === 'orm') {
        streak(ctx, r, px(x), y, len, 0.16 * ppm, '255,200,0', 0.6, 10);
      } else {
        streak(ctx, r, px(x), y, len, 0.12 * ppm, '100,100,100', 0.5, 8);
      }
    }
    // random weeps from bolts and the fender brackets
    for (let i = 0; i < 9; i++) {
      const x = (r() * 2 - 1) * d.halfBeam * 0.85;
      const y = d.yTop - 0.1 - r() * (d.yTop - 0.4);
      const col = pass === 'albedo' ? '110,58,26' : pass === 'orm' ? '255,190,0' : '105,105,105';
      streak(ctx, r, px(x), py(y), (0.3 + r() * 0.8) * ppm, 0.05 * ppm, col, pass === 'albedo' ? 0.55 : 0.4, 4);
    }
    return c;
  };
  const albedo = draw('albedo');
  const orm = draw('orm');
  const normal = heightToNormal(draw('height'), 2.0, false);
  return { map: tex(albedo, true, false), orm: tex(orm, false, false), normal: tex(normal, false, false) };
}

/** Crab-pot netting: diamond mesh with alpha. */
export function makeNetTexture(): THREE.CanvasTexture {
  const S = 256;
  const [c, ctx] = canvas(S, S);
  ctx.clearRect(0, 0, S, S);
  ctx.strokeStyle = 'rgba(255,255,255,1)';
  ctx.lineWidth = 5;
  const n = 6;
  const step = S / n;
  for (let i = -n; i <= 2 * n; i++) {
    ctx.beginPath();
    ctx.moveTo(i * step, 0);
    ctx.lineTo(i * step + S, S);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(i * step, 0);
    ctx.lineTo(i * step - S, S);
    ctx.stroke();
  }
  const t = tex(c, true, true);
  return t;
}

/**
 * What the two drawings of the assistant's orb share: the full one on the
 * home screen (`Orb.tsx`, Three.js) and the small one beside the dock and in
 * the older overlay (`MiniOrb.tsx`, a 2D canvas). A glowing sphere of points
 * joined by fine lines, inside rings, in one warm colour per phase.
 */
import type { Phase } from "../voice/channel";

/** The orb's colour per phase, as 0-255 RGB. */
export const PHASE_COLOUR: Record<Phase, [number, number, number]> = {
  off: [120, 92, 70],
  idle: [255, 138, 31],
  listening: [255, 150, 40],
  thinking: [255, 186, 72],
  speaking: [255, 128, 24],
  error: [255, 64, 56],
};

/** How bright the orb is per phase, before the voice's level. */
export const PHASE_INTENSITY: Record<Phase, number> = {
  off: 0.35,
  idle: 0.75,
  listening: 0.95,
  thinking: 1.0,
  speaking: 1.0,
  error: 0.9,
};

/** How fast the sphere turns per phase, radians a second. */
export const PHASE_SPIN: Record<Phase, number> = {
  off: 0.03,
  idle: 0.12,
  listening: 0.18,
  thinking: 0.55,
  speaking: 0.22,
  error: 0.06,
};

/** Whether the voice's level moves the orb in this phase. */
export function followsLevel(phase: Phase): boolean {
  return phase === "listening" || phase === "speaking";
}

/** How many times faster the sphere turns while the person is talking to it. */
export const TALKING_SPIN = 20;

/** The voice's swell (0-1) at which the person counts as fully talking. */
const TALKING_FULL = 0.25;

/**
 * How much the person is talking, 0-1: the swell while the orb listens, and
 * nothing in any other phase (its own voice while speaking is not the
 * person's).
 */
export function talking(phase: Phase, swell: number): number {
  return phase === "listening" ? Math.min(1, Math.max(0, swell) / TALKING_FULL) : 0;
}

/**
 * How fast the sphere turns, radians a second: the phase's spin, up to
 * `TALKING_SPIN` times it while the person talks.
 */
export function spinRate(phase: Phase, swell: number): number {
  return PHASE_SPIN[phase] * (1 + (TALKING_SPIN - 1) * talking(phase, swell));
}

/** One ray of light leaving the sphere: a jagged polyline and its age. */
export type Bolt = { points: Float32Array; age: number; life: number };

/** The most rays alive at once, so a drawing can size its buffers. */
export const MAX_BOLTS = 14;
/** Points of one ray's polyline, its branch included (as line pairs). */
export const BOLT_SEGMENTS = 9;

/**
 * The rays that leave the orb while the person talks, as if it were already
 * thinking: short-lived jagged sparks from the sphere's rim outwards, in the
 * orb's own units (the sphere's radius is 1, `reach` the farthest a ray
 * goes). Each `step` ages them and spawns `rate` new ones a second; `pairs`
 * gives the alive ones as line segments with their brightness. Seeded, so a
 * test sees the same rays every time.
 */
export class BoltField {
  readonly bolts: Bolt[] = [];
  private carry = 0;
  private seed: number;

  constructor(
    private readonly reach: number,
    seed = 11,
  ) {
    this.seed = seed;
  }

  private random(): number {
    this.seed = (this.seed * 16807) % 2147483647;
    return this.seed / 2147483647;
  }

  /** Ages the rays by `dt` seconds and spawns `rate` a second. */
  step(dt: number, rate: number) {
    for (const bolt of this.bolts) bolt.age += dt;
    for (let i = this.bolts.length - 1; i >= 0; i--) {
      if (this.bolts[i].age >= this.bolts[i].life) this.bolts.splice(i, 1);
    }
    this.carry += Math.max(0, rate) * dt;
    if (rate <= 0) this.carry = 0;
    while (this.carry >= 1) {
      this.carry -= 1;
      if (this.bolts.length < MAX_BOLTS) this.bolts.push(this.spawn());
    }
  }

  private spawn(): Bolt {
    const angle = this.random() * Math.PI * 2;
    const start = 1.02;
    const end = start + (this.reach - start) * (0.45 + this.random() * 0.55);
    const main = 6;
    // `BOLT_SEGMENTS` points: the main stroke, then a branch from its middle
    const points = new Float32Array(BOLT_SEGMENTS * 2);
    const c = Math.cos(angle);
    const s = Math.sin(angle);
    let bend = 0;
    for (let i = 0; i < main; i++) {
      const along = i / (main - 1);
      const radius = start + (end - start) * along;
      bend = i === 0 ? 0 : bend * 0.4 + (this.random() - 0.5) * 0.16 * (end - start);
      points[i * 2] = c * radius - s * bend;
      points[i * 2 + 1] = s * radius + c * bend;
    }
    const from = 2;
    const side = this.random() < 0.5 ? -1 : 1;
    let x = points[from * 2];
    let y = points[from * 2 + 1];
    for (let i = main; i < BOLT_SEGMENTS; i++) {
      const step = ((end - start) / (main - 1)) * 0.8;
      const turn = angle + side * (0.5 + this.random() * 0.4);
      x += Math.cos(turn) * step;
      y += Math.sin(turn) * step;
      points[i * 2] = x;
      points[i * 2 + 1] = y;
    }
    return { points, age: 0, life: 0.12 + this.random() * 0.16 };
  }

  /**
   * The alive rays as segments `[x1, y1, x2, y2, brightness]`, brightness
   * 0-1 flickering out as each ray ages.
   */
  segments(): number[][] {
    const out: number[][] = [];
    const main = 6;
    for (const bolt of this.bolts) {
      const left = 1 - bolt.age / bolt.life;
      const flicker = 0.6 + 0.4 * Math.sin(bolt.age * 90);
      const light = Math.max(0, left * flicker);
      const p = bolt.points;
      for (let i = 0; i < main - 1; i++) out.push([p[i * 2], p[i * 2 + 1], p[i * 2 + 2], p[i * 2 + 3], light]);
      let fromX = p[2 * 2];
      let fromY = p[2 * 2 + 1];
      for (let i = main; i < BOLT_SEGMENTS; i++) {
        out.push([fromX, fromY, p[i * 2], p[i * 2 + 1], light * 0.6]);
        fromX = p[i * 2];
        fromY = p[i * 2 + 1];
      }
    }
    return out;
  }
}

/** Rays a second while the person talks, from a hint to a storm. */
export function boltRate(phase: Phase, swell: number): number {
  const amount = talking(phase, swell);
  return amount < 0.15 ? 0 : 4 + amount * 18;
}

/**
 * `count` points spread evenly over a sphere of radius 1 (a Fibonacci
 * lattice), as x, y, z triples. `jitter` pulls each one slightly inward so
 * the surface reads as a volume, the same way on every load.
 */
export function spherePoints(count: number, jitter = 0): Float32Array {
  const points = new Float32Array(count * 3);
  const golden = Math.PI * (3 - Math.sqrt(5));
  let seed = 7;
  const random = () => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  };
  for (let i = 0; i < count; i++) {
    const y = 1 - (i / (count - 1)) * 2;
    const radius = Math.sqrt(1 - y * y);
    const theta = golden * i;
    const scale = 1 - random() * jitter;
    points[i * 3] = Math.cos(theta) * radius * scale;
    points[i * 3 + 1] = y * scale;
    points[i * 3 + 2] = Math.sin(theta) * radius * scale;
  }
  return points;
}

/**
 * The lines of the mesh: each point joined to its `k` nearest neighbours,
 * every pair once, as index pairs.
 */
export function nearestPairs(points: Float32Array, k: number): Uint32Array {
  const count = points.length / 3;
  const seen = new Set<number>();
  const pairs: number[] = [];
  const best: { j: number; d: number }[] = [];
  for (let i = 0; i < count; i++) {
    best.length = 0;
    for (let j = 0; j < count; j++) {
      if (j === i) continue;
      const dx = points[i * 3] - points[j * 3];
      const dy = points[i * 3 + 1] - points[j * 3 + 1];
      const dz = points[i * 3 + 2] - points[j * 3 + 2];
      const d = dx * dx + dy * dy + dz * dz;
      if (best.length < k) {
        best.push({ j, d });
        best.sort((a, b) => a.d - b.d);
      } else if (d < best[k - 1].d) {
        best[k - 1] = { j, d };
        best.sort((a, b) => a.d - b.d);
      }
    }
    for (const { j } of best) {
      const key = i < j ? i * count + j : j * count + i;
      if (seen.has(key)) continue;
      seen.add(key);
      pairs.push(i, j);
    }
  }
  return Uint32Array.from(pairs);
}

/** Whether the person asked for less motion. */
export function prefersReducedMotion(): boolean {
  return typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
}

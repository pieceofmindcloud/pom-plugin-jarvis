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

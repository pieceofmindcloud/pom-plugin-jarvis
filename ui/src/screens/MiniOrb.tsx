/**
 * The assistant's orb drawn small, on a 2D canvas: beside the dock while it
 * listens, thinks or speaks, in the overlay of an older POM, and in place of
 * the WebGL orb where there is no WebGL. The same look as `Orb.tsx` - a
 * turning sphere of glowing points joined by lines, a hot core, and with
 * `rings` a bright ring and a segmented band - without Three.js, so the shell
 * slots stay light. While the person talks it spins up to twenty times
 * faster and throws rays of light. Under reduced motion it holds one still
 * frame per phase.
 */
import { useEffect, useRef } from "react";
import type { Phase } from "../voice/channel";
import {
  BoltField,
  boltRate,
  followsLevel,
  nearestPairs,
  PHASE_COLOUR,
  PHASE_INTENSITY,
  prefersReducedMotion,
  spherePoints,
  spinRate,
} from "./orbStyle";

type Props = { phase: Phase; level: () => number; className?: string; rings?: boolean };

const POINTS = 160;
const points = spherePoints(POINTS, 0.04);
const pairs = nearestPairs(points, 2);

export function MiniOrb({ phase, level, className, rings = false }: Props) {
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const redraw = useRef<(() => void) | null>(null);

  useEffect(() => {
    const element = canvas.current;
    const context = element?.getContext("2d");
    if (!element || !context) return;
    const reduced = prefersReducedMotion();
    const projected = new Float32Array(POINTS * 3);
    let angle = 0.6;
    // the sphere is 0.78 of the half-size without rings, 0.56 with them
    const bolts = new BoltField(rings ? 1.45 : 1.26);
    let swell = 0;
    let colour = [...PHASE_COLOUR[phaseRef.current]];
    let last = performance.now();
    let elapsed = 0;

    const draw = (now: number) => {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      elapsed += reduced ? 0 : dt;
      const ratio = window.devicePixelRatio || 1;
      const width = element.clientWidth;
      const height = element.clientHeight;
      if (element.width !== Math.round(width * ratio) || element.height !== Math.round(height * ratio)) {
        element.width = Math.round(width * ratio);
        element.height = Math.round(height * ratio);
      }
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
      context.clearRect(0, 0, width, height);

      const current = phaseRef.current;
      const heard = followsLevel(current) ? Math.min(1, level()) : 0;
      swell += (heard - swell) * (heard > swell ? 0.35 : 0.06);
      const goal = PHASE_COLOUR[current];
      colour = reduced ? [...goal] : colour.map((c, i) => c + (goal[i] - c) * 0.1);
      const [r, g, b] = colour.map(Math.round);
      const intensity = PHASE_INTENSITY[current] + swell * 0.6;
      angle += reduced ? 0 : spinRate(current, swell) * 1.6 * dt;
      bolts.step(reduced ? 0 : dt, reduced ? 0 : boltRate(current, swell));

      const cx = width / 2;
      const cy = height / 2;
      const size = Math.min(width, height) / 2;
      const radius = size * (rings ? 0.56 : 0.78) * (1 + swell * 0.08);
      context.globalCompositeOperation = "lighter";

      // the core
      const core = context.createRadialGradient(cx, cy, 0, cx, cy, radius * 1.25);
      core.addColorStop(0, `rgba(255, 236, 210, ${0.55 * intensity})`);
      core.addColorStop(0.35, `rgba(${r}, ${g}, ${b}, ${0.38 * intensity})`);
      core.addColorStop(1, `rgba(${r}, ${g}, ${b}, 0)`);
      context.fillStyle = core;
      context.fillRect(cx - radius * 1.3, cy - radius * 1.3, radius * 2.6, radius * 2.6);

      // the sphere, turned about y and tilted towards the viewer
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);
      const tilt = 0.35;
      const ct = Math.cos(tilt);
      const st = Math.sin(tilt);
      for (let i = 0; i < POINTS; i++) {
        const x = points[i * 3];
        const y = points[i * 3 + 1];
        const z = points[i * 3 + 2];
        const x1 = x * cos + z * sin;
        const z1 = -x * sin + z * cos;
        const y2 = y * ct - z1 * st;
        const z2 = y * st + z1 * ct;
        projected[i * 3] = cx + x1 * radius;
        projected[i * 3 + 1] = cy - y2 * radius;
        projected[i * 3 + 2] = z2;
      }
      context.lineWidth = 0.6;
      for (let p = 0; p < pairs.length; p += 2) {
        const a = pairs[p];
        const c = pairs[p + 1];
        const depth = (projected[a * 3 + 2] + projected[c * 3 + 2] + 2) / 4;
        context.strokeStyle = `rgba(${r}, ${g}, ${b}, ${(0.06 + depth * 0.38) * intensity})`;
        context.beginPath();
        context.moveTo(projected[a * 3], projected[a * 3 + 1]);
        context.lineTo(projected[c * 3], projected[c * 3 + 1]);
        context.stroke();
      }
      for (let i = 0; i < POINTS; i++) {
        const depth = (projected[i * 3 + 2] + 1) / 2;
        const twinkle = 0.7 + 0.3 * Math.sin(elapsed * 2 + i * 1.7);
        context.fillStyle = `rgba(255, ${Math.min(255, g + 60)}, ${Math.min(255, b + 80)}, ${(0.15 + depth * 0.85) * twinkle * intensity})`;
        const dot = 0.5 + depth * 1.1;
        context.fillRect(projected[i * 3] - dot / 2, projected[i * 3 + 1] - dot / 2, dot, dot);
      }

      // the rim of light
      context.strokeStyle = `rgba(${r}, ${g}, ${b}, ${0.55 * intensity})`;
      context.lineWidth = 1;
      context.beginPath();
      context.arc(cx, cy, radius * 1.02, 0, Math.PI * 2);
      context.stroke();

      // the rays the sphere throws while the person talks
      const rays = bolts.segments();
      if (rays.length) {
        context.lineCap = "round";
        for (const [x1, y1, x2, y2, light] of rays) {
          const a = light * intensity;
          context.strokeStyle = `rgba(${r}, ${g}, ${b}, ${0.45 * a})`;
          context.lineWidth = 2.2;
          context.beginPath();
          context.moveTo(cx + x1 * radius, cy - y1 * radius);
          context.lineTo(cx + x2 * radius, cy - y2 * radius);
          context.stroke();
          context.strokeStyle = `rgba(255, 240, 220, ${0.85 * a})`;
          context.lineWidth = 0.8;
          context.stroke();
        }
      }

      if (rings) {
        context.shadowColor = `rgba(${r}, ${g}, ${b}, 0.9)`;
        context.shadowBlur = 8;
        context.strokeStyle = `rgba(${r}, ${g}, ${b}, ${0.9 * intensity})`;
        context.lineWidth = 1.2;
        context.beginPath();
        context.arc(cx, cy, size * 0.7, 0, Math.PI * 2);
        context.stroke();
        context.shadowBlur = 0;
        const turn = elapsed * (current === "thinking" ? 0.6 : 0.08);
        for (let i = 0; i < 24; i++) {
          const from = turn + (i / 24) * Math.PI * 2;
          context.strokeStyle = `rgba(${r}, ${g}, ${b}, ${(i % 3 === 0 ? 0.45 : 0.18) * intensity})`;
          context.lineWidth = size * (i % 3 === 0 ? 0.08 : 0.05);
          context.beginPath();
          context.arc(cx, cy, size * 0.82, from, from + (Math.PI * 2) / 24 - 0.06);
          context.stroke();
        }
        context.strokeStyle = `rgba(${r}, ${g}, ${b}, ${0.3 * intensity})`;
        context.lineWidth = 1;
        context.beginPath();
        context.arc(cx, cy, size * 0.96, 0, Math.PI * 2);
        context.stroke();
      }
      context.globalCompositeOperation = "source-over";
    };

    let frame = 0;
    const loop = (now: number) => {
      draw(now);
      frame = reduced || document.hidden ? 0 : requestAnimationFrame(loop);
    };
    const wake = () => {
      if (!frame && !document.hidden) frame = requestAnimationFrame(loop);
    };
    redraw.current = () => (reduced ? draw(performance.now()) : wake());
    frame = requestAnimationFrame(loop);
    document.addEventListener("visibilitychange", wake);
    return () => {
      cancelAnimationFrame(frame);
      redraw.current = null;
      document.removeEventListener("visibilitychange", wake);
    };
  }, [level, rings]);

  useEffect(() => {
    redraw.current?.();
  }, [phase]);

  return <canvas ref={canvas} className={className} aria-hidden="true" />;
}

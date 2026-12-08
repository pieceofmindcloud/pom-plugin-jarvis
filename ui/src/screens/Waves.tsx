/**
 * The assistant's waves: layered translucent curves in the panel's accent
 * colours (iris, aqua, lime, sky), blended so they glow where they cross.
 * Their height follows `level` (the microphone while listening, the voice
 * while speaking), eased so a loud frame swells and fades instead of jumping.
 * Thinking folds them into a slow breathing glow. Under reduced motion it is
 * one still curve.
 */
import { useEffect, useRef } from "react";
import type { Phase } from "../voice/channel";

type Props = { phase: Phase; level: () => number; reducedMotion: boolean };

const CURVES = [
  { token: "--iris", speed: 1.0, frequency: 1.6, weight: 1.0 },
  { token: "--aqua", speed: 1.35, frequency: 2.1, weight: 0.8 },
  { token: "--lime", speed: 0.8, frequency: 1.3, weight: 0.6 },
  { token: "--sky", speed: 1.7, frequency: 2.6, weight: 0.45 },
];

function color(token: string, alpha: number): string {
  const value = getComputedStyle(document.documentElement).getPropertyValue(token).trim();
  return value ? `rgb(${value.split(/\s+/).join(" ")} / ${alpha})` : `rgba(140, 120, 255, ${alpha})`;
}

/** Height of the envelope at `x` in 0..1: zero at the edges, full in the middle. */
export function envelope(x: number): number {
  const centred = (x - 0.5) * 2;
  return Math.pow(1 - centred * centred, 2.2);
}

export function Waves({ phase, level, reducedMotion }: Props) {
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const phaseRef = useRef(phase);
  phaseRef.current = phase;

  useEffect(() => {
    const element = canvas.current;
    const context = element?.getContext("2d");
    if (!element || !context) return;
    let frame = 0;
    let amplitude = 0.1;
    let start = performance.now();
    const colours = CURVES.map((c) => ({ ...c, fill: color(c.token, 0.32), stroke: color(c.token, 0.9) }));

    const draw = (now: number) => {
      const ratio = window.devicePixelRatio || 1;
      const width = element.clientWidth;
      const height = element.clientHeight;
      if (element.width !== Math.round(width * ratio) || element.height !== Math.round(height * ratio)) {
        element.width = Math.round(width * ratio);
        element.height = Math.round(height * ratio);
      }
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
      context.clearRect(0, 0, width, height);
      const t = reducedMotion ? 0 : (now - start) / 1000;
      const current = phaseRef.current;
      const target =
        current === "thinking"
          ? 0.28 + 0.12 * Math.sin(t * 2.4)
          : current === "listening" || current === "speaking"
            ? 0.12 + level() * 0.88
            : 0.06;
      // rise fast, fall slowly: speech keeps the waves up between syllables
      amplitude += (target - amplitude) * (target > amplitude ? 0.35 : 0.08);
      const middle = height / 2;
      context.globalCompositeOperation = "lighter";
      for (const [index, curve] of colours.entries()) {
        const shift = current === "thinking" ? t * 0.9 + index * 1.7 : t * curve.speed * 2.2 + index;
        context.beginPath();
        for (let px = 0; px <= width; px += 2) {
          const x = px / width;
          const y = Math.sin(x * Math.PI * 2 * curve.frequency + shift) * envelope(x) * curve.weight * amplitude * (middle - 4);
          if (px === 0) context.moveTo(px, middle - y);
          else context.lineTo(px, middle - y);
        }
        for (let px = width; px >= 0; px -= 2) {
          const x = px / width;
          const y = Math.sin(x * Math.PI * 2 * curve.frequency + shift) * envelope(x) * curve.weight * amplitude * (middle - 4);
          context.lineTo(px, middle + y);
        }
        context.closePath();
        context.fillStyle = curve.fill;
        context.fill();
        context.strokeStyle = curve.stroke;
        context.lineWidth = 1;
        context.stroke();
      }
      context.globalCompositeOperation = "source-over";
      if (!reducedMotion) frame = requestAnimationFrame(draw);
    };
    frame = requestAnimationFrame(draw);
    const restart = () => {
      start = performance.now() - 1;
    };
    window.addEventListener("resize", restart);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", restart);
    };
    // a still frame is drawn again when the phase changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [level, reducedMotion, reducedMotion ? phase : null]);

  return <canvas ref={canvas} className="pb-waves" aria-hidden="true" />;
}

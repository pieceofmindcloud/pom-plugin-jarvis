/**
 * The assistant's orb on the home screen, in WebGL (Three.js): a sphere of
 * glowing points joined by fine lines, turning in depth, with a hot core and
 * a rim of light, inside flat rings - a bright thin ring, a segmented band, a
 * scale of ticks and an outer glass ring with markers and flares - all lifted
 * by a bloom pass. The phase sets its colour, brightness and speed; while it
 * listens or speaks the voice's level swells it, and while the person talks
 * the sphere spins up to twenty times faster and throws rays of light out to
 * the rings, as if it were already thinking. It draws only while on
 * screen and the tab is visible; under reduced motion it holds one still
 * frame per phase. Without WebGL it falls back to the 2D `MiniOrb`.
 *
 * Lives in its own module (`ui/main.js`, with the home screen), so the shell
 * slots that load on every screen never carry Three.js.
 */
import { useEffect, useRef, useState } from "react";
import {
  ACESFilmicToneMapping,
  AdditiveBlending,
  BufferAttribute,
  BufferGeometry,
  CanvasTexture,
  Color,
  Group,
  LineBasicMaterial,
  LineSegments,
  Mesh,
  MeshBasicMaterial,
  PerspectiveCamera,
  PlaneGeometry,
  Points,
  RingGeometry,
  Scene,
  ShaderMaterial,
  SphereGeometry,
  Sprite,
  SpriteMaterial,
  Vector2,
  WebGLRenderer,
  type Material,
} from "three";
import { EffectComposer } from "three/addons/postprocessing/EffectComposer.js";
import { OutputPass } from "three/addons/postprocessing/OutputPass.js";
import { RenderPass } from "three/addons/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "three/addons/postprocessing/UnrealBloomPass.js";
import type { Phase } from "../voice/channel";
import { MiniOrb } from "./MiniOrb";
import {
  BOLT_SEGMENTS,
  BoltField,
  boltRate,
  followsLevel,
  MAX_BOLTS,
  nearestPairs,
  PHASE_COLOUR,
  PHASE_INTENSITY,
  prefersReducedMotion,
  spherePoints,
  spinRate,
} from "./orbStyle";

type Props = { phase: Phase; level: () => number; className?: string };

const POINTS = 1400;
/** Far enough that the outer ring sits well inside the canvas's faded edge. */
const CAMERA_Z = 8.4;
/** The vertical field of view, in degrees, of a square or wide box. */
const FOV = 35;
/** How far the near and far sides of the sphere are, for the shaders' fade. */
const NEAR_SIDE = (CAMERA_Z - 1).toFixed(2);

const POINT_VERTEX = /* glsl */ `
  uniform float uTime;
  uniform float uSize;
  uniform float uPulse;
  attribute float aSeed;
  varying float vAlpha;
  void main() {
    vec4 view = modelViewMatrix * vec4(position * (1.0 + uPulse * 0.05 * sin(uTime * 3.0 + aSeed * 6.28)), 1.0);
    // the near side of the sphere bright, the far side faint
    float facing = clamp(1.0 - (-view.z - ${NEAR_SIDE}) / 2.0, 0.0, 1.0);
    vAlpha = mix(0.15, 1.0, facing) * (0.6 + 0.4 * sin(uTime * (1.2 + aSeed * 2.0) + aSeed * 40.0));
    gl_PointSize = uSize * (0.6 + aSeed * 0.8) * (${CAMERA_Z.toFixed(1)} / -view.z);
    gl_Position = projectionMatrix * view;
  }
`;
const POINT_FRAGMENT = /* glsl */ `
  uniform vec3 uColor;
  uniform float uIntensity;
  varying float vAlpha;
  void main() {
    float d = length(gl_PointCoord - 0.5) * 2.0;
    float glow = pow(max(1.0 - d, 0.0), 2.2);
    gl_FragColor = vec4(mix(uColor, vec3(1.0, 0.8, 0.5), glow * 0.3) * glow * vAlpha * uIntensity, 1.0);
  }
`;
const LINE_VERTEX = /* glsl */ `
  varying float vAlpha;
  void main() {
    vec4 view = modelViewMatrix * vec4(position, 1.0);
    vAlpha = mix(0.03, 0.26, clamp(1.0 - (-view.z - ${NEAR_SIDE}) / 2.0, 0.0, 1.0));
    gl_Position = projectionMatrix * view;
  }
`;
const LINE_FRAGMENT = /* glsl */ `
  uniform vec3 uColor;
  uniform float uIntensity;
  varying float vAlpha;
  void main() {
    gl_FragColor = vec4(uColor * vAlpha * uIntensity, 1.0);
  }
`;
const SHELL_VERTEX = /* glsl */ `
  varying vec3 vNormal;
  varying vec3 vView;
  void main() {
    vec4 view = modelViewMatrix * vec4(position, 1.0);
    vNormal = normalize(normalMatrix * normal);
    vView = normalize(-view.xyz);
    gl_Position = projectionMatrix * view;
  }
`;
const SHELL_FRAGMENT = /* glsl */ `
  uniform vec3 uColor;
  uniform float uIntensity;
  varying vec3 vNormal;
  varying vec3 vView;
  void main() {
    float facing = clamp(dot(vNormal, vView), 0.0, 1.0);
    float rim = pow(1.0 - facing, 3.2);
    float body = pow(facing, 2.0) * 0.06;
    gl_FragColor = vec4(uColor * (rim * 0.55 + body) * uIntensity, 1.0);
  }
`;

/** A soft round glow, drawn once, for the core and the flares. */
function glowTexture(): CanvasTexture {
  const size = 128;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const context = canvas.getContext("2d")!;
  const gradient = context.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  gradient.addColorStop(0, "rgba(255,255,255,1)");
  gradient.addColorStop(0.18, "rgba(255,255,255,0.65)");
  gradient.addColorStop(0.45, "rgba(255,255,255,0.15)");
  gradient.addColorStop(1, "rgba(255,255,255,0)");
  context.fillStyle = gradient;
  context.fillRect(0, 0, size, size);
  return new CanvasTexture(canvas);
}

/** An arc of a flat ring, `from` and `length` in radians. */
function arc(inner: number, outer: number, from: number, length: number, material: Material): Mesh {
  return new Mesh(new RingGeometry(inner, outer, Math.max(8, Math.round(length * 40)), 1, from, length), material);
}

/** Radial ticks between `inner` and `outer`, every `long`-th one longer. */
function ticks(count: number, inner: number, outer: number, long: number, material: Material): LineSegments {
  const positions = new Float32Array(count * 6);
  for (let i = 0; i < count; i++) {
    const angle = (i / count) * Math.PI * 2;
    const extra = i % long === 0 ? 0.035 : 0;
    const c = Math.cos(angle);
    const s = Math.sin(angle);
    positions.set([c * (inner - extra), s * (inner - extra), 0, c * (outer + extra), s * (outer + extra), 0], i * 6);
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new BufferAttribute(positions, 3));
  return new LineSegments(geometry, material);
}

function webglAvailable(): boolean {
  try {
    const canvas = document.createElement("canvas");
    return Boolean(canvas.getContext("webgl2") ?? canvas.getContext("webgl"));
  } catch {
    return false;
  }
}

export function Orb({ phase, level, className }: Props) {
  const host = useRef<HTMLDivElement | null>(null);
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const redraw = useRef<(() => void) | null>(null);
  const [fallback] = useState(() => !webglAvailable());

  useEffect(() => {
    const element = host.current;
    if (!element || fallback) return;
    const reduced = prefersReducedMotion();

    // transparent: the HUD's own glow and grid show around the orb
    const renderer = new WebGLRenderer({ antialias: true, alpha: true, premultipliedAlpha: false, powerPreference: "low-power" });
    renderer.setClearColor(0x000000, 0);
    renderer.toneMapping = ACESFilmicToneMapping;
    renderer.toneMappingExposure = 0.85;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    element.appendChild(renderer.domElement);

    const scene = new Scene();
    const camera = new PerspectiveCamera(FOV, 1, 0.1, 50);
    camera.position.set(0, 0, CAMERA_Z);

    const colour = new Color();
    {
      const [r, g, b] = PHASE_COLOUR[phaseRef.current];
      colour.setRGB(r / 255, g / 255, b / 255).convertSRGBToLinear();
    }
    // materials copy a colour when made: these get the phase's colour each frame
    const tinted: { color: Color }[] = [];
    const tint = <T extends { color: Color; dispose: () => void }>(material: T): T => {
      tinted.push(material);
      return keep(material);
    };
    const uniforms = {
      uColor: { value: colour },
      uIntensity: { value: 1 },
      uTime: { value: 0 },
      uSize: { value: 3.0 * renderer.getPixelRatio() },
      uPulse: { value: 0 },
    };
    const glow = glowTexture();
    const disposables: { dispose: () => void }[] = [glow];
    const keep = <T extends { dispose: () => void }>(item: T): T => {
      disposables.push(item);
      return item;
    };

    // ── the sphere: points, the mesh of lines, the rim of light ──────────
    const sphere = new Group();
    sphere.rotation.x = 0.35;
    scene.add(sphere);
    const points = spherePoints(POINTS, 0.05);
    const pointGeometry = keep(new BufferGeometry());
    pointGeometry.setAttribute("position", new BufferAttribute(points, 3));
    const seeds = new Float32Array(POINTS);
    for (let i = 0; i < POINTS; i++) {
      const value = Math.sin(i * 12.9898) * 43758.5453;
      seeds[i] = value - Math.floor(value);
    }
    pointGeometry.setAttribute("aSeed", new BufferAttribute(seeds, 1));
    const additive = { transparent: true, depthWrite: false, blending: AdditiveBlending } as const;
    sphere.add(
      new Points(
        pointGeometry,
        keep(new ShaderMaterial({ uniforms, vertexShader: POINT_VERTEX, fragmentShader: POINT_FRAGMENT, ...additive })),
      ),
    );
    const lineGeometry = keep(new BufferGeometry());
    lineGeometry.setAttribute("position", new BufferAttribute(points, 3));
    lineGeometry.setIndex(new BufferAttribute(nearestPairs(points, 3), 1));
    sphere.add(
      new LineSegments(
        lineGeometry,
        keep(new ShaderMaterial({ uniforms, vertexShader: LINE_VERTEX, fragmentShader: LINE_FRAGMENT, ...additive })),
      ),
    );
    sphere.add(
      new Mesh(
        keep(new SphereGeometry(1.02, 64, 48)),
        keep(new ShaderMaterial({ uniforms, vertexShader: SHELL_VERTEX, fragmentShader: SHELL_FRAGMENT, ...additive })),
      ),
    );

    // the hot core, behind the points
    const coreMaterial = tint(new SpriteMaterial({ map: glow, color: colour, ...additive, opacity: 0.2 }));
    const core = new Sprite(coreMaterial);
    core.scale.setScalar(1.9);
    scene.add(core);

    // ── the rings, flat and facing the camera ─────────────────────────────
    const rings = new Group();
    scene.add(rings);
    const bright = tint(new MeshBasicMaterial({ color: colour, ...additive, opacity: 0.95 }));
    const soft = tint(new MeshBasicMaterial({ color: colour, ...additive, opacity: 0.3 }));
    const faint = tint(new MeshBasicMaterial({ color: colour, ...additive, opacity: 0.12 }));

    rings.add(arc(1.17, 1.185, 0, Math.PI * 2, bright));

    const band = new Group();
    for (let i = 0; i < 24; i++) {
      const from = (i / 24) * Math.PI * 2;
      const wide = i % 3 === 0;
      band.add(arc(wide ? 1.3 : 1.33, 1.4, from, (Math.PI * 2) / 24 - 0.05, wide ? soft : faint));
    }
    rings.add(band);

    const scale = ticks(180, 1.52, 1.56, 5, tint(new LineBasicMaterial({ color: colour, ...additive, opacity: 0.45 })));
    rings.add(scale);

    rings.add(arc(1.79, 1.8, 0, Math.PI * 2, soft));
    rings.add(arc(2.0, 2.006, 0, Math.PI * 2, faint));
    // the outer arcs, broken at the four markers
    for (let q = 0; q < 4; q++) {
      rings.add(arc(1.9, 1.96, (q * Math.PI) / 2 + 0.12, Math.PI / 2 - 0.24, faint));
    }
    // short bright accents on the diagonals, which the bloom turns into flares
    const accents = new Group();
    for (let q = 0; q < 4; q++) {
      const middle = Math.PI / 4 + (q * Math.PI) / 2;
      accents.add(arc(1.9, 1.96, middle - 0.09, 0.18, bright));
      accents.add(arc(1.3, 1.4, middle - 0.05, 0.1, bright));
    }
    rings.add(accents);
    // the four markers: a radial bar across the outer rings and a flare
    const markerMaterial = tint(new MeshBasicMaterial({ color: colour, ...additive, opacity: 0.9 }));
    const flareMaterial = tint(new SpriteMaterial({ map: glow, color: colour, ...additive, opacity: 0.55 }));
    for (let q = 0; q < 4; q++) {
      const angle = (q * Math.PI) / 2;
      const bar = new Mesh(keep(new PlaneGeometry(0.34, 0.012)), markerMaterial);
      bar.position.set(Math.cos(angle) * 1.88, Math.sin(angle) * 1.88, 0);
      bar.rotation.z = angle;
      rings.add(bar);
      const flare = new Sprite(flareMaterial);
      flare.position.set(Math.cos(angle) * 1.178, Math.sin(angle) * 1.178, 0.01);
      flare.scale.setScalar(0.22);
      rings.add(flare);
    }
    rings.traverse((object) => {
      if (object instanceof Mesh || object instanceof LineSegments) disposables.push(object.geometry);
    });

    // ── the rays it throws while the person talks, in front of the rings ──
    const boltField = new BoltField(1.62);
    const boltCapacity = MAX_BOLTS * (BOLT_SEGMENTS - 1) * 2;
    const boltPositions = new Float32Array(boltCapacity * 3);
    const boltColours = new Float32Array(boltCapacity * 3);
    const boltGeometry = keep(new BufferGeometry());
    boltGeometry.setAttribute("position", new BufferAttribute(boltPositions, 3));
    boltGeometry.setAttribute("color", new BufferAttribute(boltColours, 3));
    boltGeometry.setDrawRange(0, 0);
    const boltLines = new LineSegments(
      boltGeometry,
      keep(new LineBasicMaterial({ vertexColors: true, ...additive })),
    );
    boltLines.position.z = 0.6;
    boltLines.frustumCulled = false;
    scene.add(boltLines);
    const hot = new Color(1, 0.92, 0.8);
    const boltColour = new Color();

    // ── bloom ─────────────────────────────────────────────────────────────
    const composer = new EffectComposer(renderer);
    composer.addPass(new RenderPass(scene, camera));
    const bloom = new UnrealBloomPass(new Vector2(1, 1), 0.6, 0.35, 0.2);
    composer.addPass(bloom);
    composer.addPass(new OutputPass());
    disposables.push(bloom, composer, renderer);

    const resize = () => {
      const width = Math.max(1, element.clientWidth);
      const height = Math.max(1, element.clientHeight);
      renderer.setSize(width, height, false);
      composer.setSize(width, height);
      camera.aspect = width / height;
      // a box narrower than tall widens the view, so the rings never lose their sides
      const half = (FOV / 2) * (Math.PI / 180);
      camera.fov = camera.aspect >= 1 ? FOV : (2 * Math.atan(Math.tan(half) / camera.aspect) * 180) / Math.PI;
      camera.updateProjectionMatrix();
    };
    resize();

    let swell = 0;
    let intensity = PHASE_INTENSITY[phaseRef.current];
    const target = new Color();
    let last = performance.now();
    let elapsed = 0;

    const draw = (now: number) => {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      elapsed += reduced ? 0 : dt;
      const current = phaseRef.current;
      const heard = followsLevel(current) ? Math.min(1, level()) : 0;
      // rise fast, fall slowly: speech keeps it up between syllables
      swell += (heard - swell) * (heard > swell ? 0.35 : 0.06);
      const [r, g, b] = PHASE_COLOUR[current];
      target.setRGB(r / 255, g / 255, b / 255).convertSRGBToLinear();
      if (reduced) colour.copy(target);
      else colour.lerp(target, 0.08);
      for (const material of tinted) material.color.copy(colour);
      const goal = PHASE_INTENSITY[current] + swell * 0.7;
      intensity = reduced ? goal : intensity + (goal - intensity) * 0.1;

      uniforms.uTime.value = elapsed;
      uniforms.uIntensity.value = intensity;
      uniforms.uPulse.value = current === "thinking" ? 1 : swell;
      sphere.rotation.y += reduced ? 0 : spinRate(current, swell) * dt;
      boltField.step(reduced ? 0 : dt, reduced ? 0 : boltRate(current, swell));
      const rays = boltField.segments();
      const scaleNow = 1 + swell * 0.07;
      let vertex = 0;
      for (const [x1, y1, x2, y2, light] of rays) {
        if (vertex + 2 > boltCapacity) break;
        boltColour.copy(colour).lerp(hot, 0.55).multiplyScalar(light * 1.6);
        boltPositions.set([x1 * scaleNow, y1 * scaleNow, 0, x2 * scaleNow, y2 * scaleNow, 0], vertex * 3);
        boltColours.set([boltColour.r, boltColour.g, boltColour.b, boltColour.r, boltColour.g, boltColour.b], vertex * 3);
        vertex += 2;
      }
      boltGeometry.setDrawRange(0, vertex);
      boltGeometry.attributes.position.needsUpdate = true;
      boltGeometry.attributes.color.needsUpdate = true;
      sphere.rotation.x = 0.35 + Math.sin(elapsed * 0.25) * 0.08;
      sphere.scale.setScalar(1 + swell * 0.07);
      core.scale.setScalar(1.9 + swell * 0.6 + (current === "thinking" ? Math.sin(elapsed * 2.4) * 0.12 : 0));
      coreMaterial.opacity = 0.12 + intensity * 0.16;
      band.rotation.z += reduced ? 0 : (current === "thinking" ? 0.6 : 0.06) * dt;
      scale.rotation.z -= reduced ? 0 : 0.025 * dt;
      accents.rotation.z = Math.sin(elapsed * 0.15) * 0.04;
      bright.opacity = 0.6 + intensity * 0.2;
      bloom.strength = 0.4 + intensity * 0.35 + swell * 0.4;
      composer.render();
    };

    let frame = 0;
    let visible = true;
    const loop = (now: number) => {
      draw(now);
      frame = visible && !reduced && !document.hidden ? requestAnimationFrame(loop) : 0;
    };
    const wake = () => {
      if (!frame && visible && !document.hidden) frame = requestAnimationFrame(loop);
    };
    redraw.current = () => (reduced ? draw(performance.now()) : wake());
    frame = requestAnimationFrame(loop);

    const sizeWatch = new ResizeObserver(() => {
      resize();
      if (reduced) draw(performance.now());
    });
    sizeWatch.observe(element);
    const sight = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      wake();
    });
    sight.observe(element);
    const onVisibility = () => wake();
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      cancelAnimationFrame(frame);
      redraw.current = null;
      sizeWatch.disconnect();
      sight.disconnect();
      document.removeEventListener("visibilitychange", onVisibility);
      for (const item of disposables) item.dispose();
      renderer.domElement.remove();
    };
  }, [fallback, level]);

  // a phase change under reduced motion draws its still frame
  useEffect(() => {
    redraw.current?.();
  }, [phase]);

  if (fallback) return <MiniOrb phase={phase} level={level} className={className} rings />;
  return <div ref={host} className={className} aria-hidden="true" />;
}

#!/usr/bin/env python3
"""Draws ui/icon.png: the home screen's orb as an app icon.

The same identity as `ui/src/screens/Orb.tsx` - a glowing sphere of points
joined by fine lines, a hot core and a rim of light, inside a bright ring, a
segmented band, a scale of ticks and an outer ring with four markers - in the
orb's idle orange on the HUD's dark ground, plus a few rays leaving the
sphere, the way it looks while it listens. Needs pycairo.

    python3 scripts/render-icon.py [out.png]
"""
import math
import random
import sys
from pathlib import Path

import cairo

SIZE = 256
ORANGE = (255 / 255, 138 / 255, 31 / 255)
HOT = (1.0, 0.93, 0.82)
OUT = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).resolve().parent.parent / "ui" / "icon.png"


def sphere_points(count, jitter):
    golden = math.pi * (3 - math.sqrt(5))
    rng = random.Random(7)
    points = []
    for i in range(count):
        y = 1 - (i / (count - 1)) * 2
        radius = math.sqrt(1 - y * y)
        theta = golden * i
        scale = 1 - rng.random() * jitter
        points.append((math.cos(theta) * radius * scale, y * scale, math.sin(theta) * radius * scale))
    return points


def nearest_pairs(points, k):
    seen, pairs = set(), []
    for i, a in enumerate(points):
        near = sorted(
            (sum((a[n] - b[n]) ** 2 for n in range(3)), j) for j, b in enumerate(points) if j != i
        )[:k]
        for _, j in near:
            key = (min(i, j), max(i, j))
            if key not in seen:
                seen.add(key)
                pairs.append(key)
    return pairs


def rgba(ctx, colour, alpha):
    ctx.set_source_rgba(colour[0], colour[1], colour[2], alpha)


def arc_band(ctx, cx, cy, radius, width, start, end, alpha, colour=ORANGE):
    ctx.set_line_width(width)
    rgba(ctx, colour, alpha)
    ctx.arc(cx, cy, radius, start, end)
    ctx.stroke()


def glow(ctx, cx, cy, radius, colour, alpha):
    gradient = cairo.RadialGradient(cx, cy, 0, cx, cy, radius)
    gradient.add_color_stop_rgba(0, *colour, alpha)
    gradient.add_color_stop_rgba(0.35, *colour, alpha * 0.45)
    gradient.add_color_stop_rgba(1, *colour, 0)
    ctx.set_source(gradient)
    ctx.arc(cx, cy, radius, 0, math.tau)
    ctx.fill()


def main():
    surface = cairo.ImageSurface(cairo.FORMAT_ARGB32, SIZE, SIZE)
    ctx = cairo.Context(surface)
    cx = cy = SIZE / 2

    # the HUD's dark rounded tile with a warm glow behind the orb
    corner = SIZE * 0.22
    ctx.new_sub_path()
    for x, y, start in ((SIZE - corner, corner, -math.pi / 2), (SIZE - corner, SIZE - corner, 0),
                        (corner, SIZE - corner, math.pi / 2), (corner, corner, math.pi)):
        ctx.arc(x, y, corner, start, start + math.pi / 2)
    ctx.close_path()
    ground = cairo.RadialGradient(cx, cy * 0.9, 0, cx, cy, SIZE * 0.75)
    ground.add_color_stop_rgb(0, 0.10, 0.06, 0.04)
    ground.add_color_stop_rgb(1, 0.03, 0.025, 0.03)
    ctx.set_source(ground)
    ctx.fill_preserve()
    ctx.clip()

    ctx.set_operator(cairo.OPERATOR_ADD)
    glow(ctx, cx, cy, SIZE * 0.5, ORANGE, 0.16)

    unit = SIZE * 0.235  # the sphere's radius; the rings are in the same units as Orb.tsx
    ctx.set_line_cap(cairo.LINE_CAP_BUTT)

    # outer ring broken at the four markers, with bright accents on the diagonals
    for q in range(4):
        start = q * math.pi / 2
        arc_band(ctx, cx, cy, unit * 1.93, unit * 0.06, start + 0.14, start + math.pi / 2 - 0.14, 0.22)
        middle = start + math.pi / 4
        arc_band(ctx, cx, cy, unit * 1.93, unit * 0.06, middle - 0.1, middle + 0.1, 0.9)
        angle = start
        ctx.set_line_width(unit * 0.035)
        rgba(ctx, ORANGE, 0.95)
        ctx.move_to(cx + math.cos(angle) * unit * 1.74, cy + math.sin(angle) * unit * 1.74)
        ctx.line_to(cx + math.cos(angle) * unit * 2.04, cy + math.sin(angle) * unit * 2.04)
        ctx.stroke()
    arc_band(ctx, cx, cy, unit * 1.795, unit * 0.02, 0, math.tau, 0.35)

    # the scale of ticks
    ctx.set_line_width(max(1.0, unit * 0.012))
    for i in range(120):
        angle = i / 120 * math.tau
        long = i % 5 == 0
        inner, outer = unit * (1.5 if long else 1.53), unit * (1.6 if long else 1.57)
        rgba(ctx, ORANGE, 0.6 if long else 0.35)
        ctx.move_to(cx + math.cos(angle) * inner, cy + math.sin(angle) * inner)
        ctx.line_to(cx + math.cos(angle) * outer, cy + math.sin(angle) * outer)
        ctx.stroke()

    # the segmented band
    for i in range(24):
        start = i / 24 * math.tau + 0.12
        wide = i % 3 == 0
        arc_band(ctx, cx, cy, unit * (1.35 if wide else 1.365), unit * (0.11 if wide else 0.07),
                 start, start + math.tau / 24 - 0.07, 0.6 if wide else 0.28)

    # the bright thin ring with its flares
    arc_band(ctx, cx, cy, unit * 1.18, unit * 0.03, 0, math.tau, 0.95)
    for q in range(4):
        angle = q * math.pi / 2
        glow(ctx, cx + math.cos(angle) * unit * 1.18, cy + math.sin(angle) * unit * 1.18, unit * 0.16, HOT, 0.8)

    # the hot core
    glow(ctx, cx, cy, unit * 1.25, ORANGE, 0.55)
    glow(ctx, cx, cy, unit * 0.55, HOT, 0.45)

    # the plexus sphere, turned and tilted like the live orb
    points = sphere_points(170, 0.04)
    angle, tilt = 0.6, 0.35
    projected = []
    for x, y, z in points:
        x1 = x * math.cos(angle) + z * math.sin(angle)
        z1 = -x * math.sin(angle) + z * math.cos(angle)
        y2 = y * math.cos(tilt) - z1 * math.sin(tilt)
        z2 = y * math.sin(tilt) + z1 * math.cos(tilt)
        projected.append((cx + x1 * unit, cy - y2 * unit, z2))
    ctx.set_line_width(0.8)
    for a, b in nearest_pairs(points, 3):
        depth = (projected[a][2] + projected[b][2] + 2) / 4
        rgba(ctx, ORANGE, 0.08 + depth * 0.5)
        ctx.move_to(*projected[a][:2])
        ctx.line_to(*projected[b][:2])
        ctx.stroke()
    for px, py, pz in projected:
        depth = (pz + 1) / 2
        rgba(ctx, (1.0, 0.78, 0.55), 0.2 + depth * 0.8)
        ctx.arc(px, py, 0.7 + depth * 1.3, 0, math.tau)
        ctx.fill()
    arc_band(ctx, cx, cy, unit * 1.02, 1.4, 0, math.tau, 0.6)

    # a few rays leaving the sphere, the orb thinking as it listens
    rng = random.Random(5)
    ctx.set_line_cap(cairo.LINE_CAP_ROUND)
    ctx.set_line_join(cairo.LINE_JOIN_ROUND)
    for angle in (-0.95, 0.35, 2.3, 3.75):
        end = 1.02 + rng.uniform(0.3, 0.5)
        path, bend = [], 0.0
        for i in range(6):
            along = i / 5
            radius = 1.02 + (end - 1.02) * along
            bend = 0 if i == 0 else bend * 0.4 + rng.uniform(-0.08, 0.08)
            path.append((cx + (math.cos(angle) * radius - math.sin(angle) * bend) * unit,
                         cy + (math.sin(angle) * radius + math.cos(angle) * bend) * unit))
        for width, colour, alpha in ((5.0, ORANGE, 0.35), (2.2, ORANGE, 0.8), (1.0, HOT, 0.95)):
            ctx.set_line_width(width)
            rgba(ctx, colour, alpha)
            ctx.move_to(*path[0])
            for point in path[1:]:
                ctx.line_to(*point)
            ctx.stroke()

    surface.write_to_png(str(OUT))


if __name__ == "__main__":
    main()

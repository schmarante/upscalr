// Tracer (docs/trace.md): a raster drawing → filled vector shapes. Two stages, so the sliders can be live:
//
// - prepare(): colours, gradients and outlines (quantize.ts, gradient.ts, contour.ts) – depends on the number of
//   colours, the contrast and whether gradients are looked for;
//   a fraction of a second up to a few seconds for very large pictures.
// - shape(): outlines → lines, corners and curves (fit.ts) – depends on detail and rounding; quick, it only walks
//   along the outlines.
//
// Pure functions – no DOM, testable in Node. The worker (trace-worker.ts) keeps the result of prepare().

import { buildPalette, contrastLut, findBlends, flattenAlpha, quantize, softenBorders } from './quantize.ts';
import { stackOrder, traceContours, type Contour } from './contour.ts';
import { detectGradients, type Gradient } from './gradient.ts';
import { fitContour, type SubPath } from './fit.ts';

export type Rgb = [number, number, number];

export interface Outlines {
    width: number;
    height: number;
    /** paints: palette colours (RGB bytes), then one entry per gradient (its middle colour) – and the stacking
     *  order (paint numbers, bottom first – the first is the background) */
    palette: Uint8Array;
    order: number[];
    /** number of palette colours; paint `colors + i` is gradients[i] */
    colors: number;
    gradients: Gradient[];
    contours: Contour[];
}

/** a shape: its outline first, then its holes */
export interface Shape { paths: SubPath[] }
/** a layer: flat colour, or a gradient (then `color` is its middle colour) */
export interface Layer { color: Rgb; gradient?: Gradient; shapes: Shape[] }
export interface Drawing {
    width: number;
    height: number;
    /** colour of the page (the most frequent colour) */
    background: Rgb;
    /** bottom to top */
    layers: Layer[];
    /** number of shapes and of their nodes, of flat colours and of gradients */
    shapes: number;
    nodes: number;
    colors: number;
    gradients: number;
}

export interface PrepareOptions {
    /** at most this many colours (2…32), the background included */
    colors: number;
    /** 1 = unchanged; above 1 strengthens faint lines and clears a grey background */
    contrast: number;
    /** join colour bands without an edge between them into gradients */
    gradients: boolean;
}

export interface ShapeOptions {
    /** largest distance between the pixel outline and the result, in pixels */
    tolerance: number;
    /** shapes and holes smaller than this (square pixels) are left out */
    minArea: number;
    /** corners ↔ rounding: 1 = balanced, smaller = more corners, larger = rounder */
    rounding: number;
}

/**
 * Stage 1. `rgba` is changed (transparency → white). `skip` is asked between the steps; true stops (returns null).
 */
export function prepare(rgba: Uint8ClampedArray | Uint8Array, width: number, height: number, opt: PrepareOptions, skip?: () => boolean): Outlines | null {
    flattenAlpha(rgba);
    const lut = contrastLut(opt.contrast);
    const kind = findBlends(rgba, width, height, lut);
    if (skip?.()) return null;
    const palette = buildPalette(rgba, width, height, lut, kind, Math.max(2, Math.min(32, Math.round(opt.colors))));
    const flat = quantize(rgba, width, height, lut, kind, palette);
    if (skip?.()) return null;
    const { q, gradients } = opt.gradients ? detectGradients(rgba, lut, flat) : { q: flat, gradients: [] };
    softenBorders(rgba, lut, q, flat.count);
    if (skip?.()) return null;
    const order = stackOrder(q);
    // the bottom layer is the page and has no outline: it must be a flat colour (the most frequent one)
    const page = order.findIndex(c => c < flat.count);
    if (page > 0) order.unshift(...order.splice(page, 1));
    const contours = traceContours(q, order, skip);
    return contours && { width, height, palette: q.palette, order, colors: flat.count, gradients, contours };
}

const SLIVER_AREA = 6, SLIVER_WIDTH = 0.3;

function inside(p: Float32Array, x: number, y: number): boolean {
    let in_ = false;
    for (let i = 0, n = p.length, j = n - 2; i < n; j = i, i += 2) {
        if ((p[i + 1] > y) !== (p[j + 1] > y) && x < ((p[j] - p[i]) * (y - p[i + 1])) / (p[j + 1] - p[i + 1]) + p[i]) in_ = !in_;
    }
    return in_;
}

/** Stage 2. */
export function shape(o: Outlines, opt: ShapeOptions): Drawing {
    const rgb = (c: number): Rgb => [o.palette[c * 3], o.palette[c * 3 + 1], o.palette[c * 3 + 2]];
    const fit = { tolerance: opt.tolerance, rounding: opt.rounding };
    const layers: Layer[] = [];
    let shapes = 0, nodes = 0, gradients = 0;
    const flatColors = new Set<number>([o.order[0]]);
    for (const color of o.order.slice(1)) {
        // outlines (smallest first) and holes of this colour; each hole belongs to the smallest outline around it
        const outer: { c: Contour; box: number[]; shape: Shape }[] = [];
        const holes: Contour[] = [];
        for (const c of o.contours) {
            if (c.color !== color || Math.abs(c.area) < opt.minArea) continue;
            // a short sliver thinner than a third of a pixel: what is left of a gap or line the pixels could not show
            if (Math.abs(c.area) < SLIVER_AREA && 2 * Math.abs(c.area) / c.length < SLIVER_WIDTH) continue;
            if (c.area < 0) { holes.push(c); continue; }
            const path = fitContour(c.pts, fit);
            if (!path) continue;
            let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
            for (let i = 0; i < c.pts.length; i += 2) {
                const x = c.pts[i], y = c.pts[i + 1];
                if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
            }
            outer.push({ c, box: [x0, y0, x1, y1], shape: { paths: [path] } });
        }
        outer.sort((a, b) => a.c.area - b.c.area);
        for (const hole of holes) {
            const x = hole.pts[0], y = hole.pts[1];
            const parent = outer.find(s => s.c.area > -hole.area && x >= s.box[0] && x <= s.box[2] && y >= s.box[1] && y <= s.box[3] && inside(s.c.pts, x, y));
            if (!parent) continue;
            const path = fitContour(hole.pts, fit);
            if (path) parent.shape.paths.push(path);
        }
        if (!outer.length) continue;
        // larger shapes first (below), as they were found
        outer.reverse();
        for (const s of outer) for (const p of s.shape.paths) nodes += p.curve.length;
        shapes += outer.length;
        const gradient = color >= o.colors ? o.gradients[color - o.colors] : undefined;
        if (gradient) gradients++; else flatColors.add(color);
        layers.push({ color: rgb(color), gradient, shapes: outer.map(s => s.shape) });
    }
    return { width: o.width, height: o.height, background: rgb(o.order[0]), layers, shapes, nodes, colors: flatColors.size, gradients };
}

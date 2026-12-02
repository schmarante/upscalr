// Tracer, step 2 (docs/trace.md): outlines of every colour, placed between the pixels.
//
// Each colour is a layer; layers are stacked by area (largest at the bottom, thin lines on top). For a layer every
// pixel has a coverage 0…1 (quantize.ts: the share of that colour in the pixel). The outline runs where the coverage
// crosses one half ("marching squares" on the pixel centres; between two centres: cross()) – for a rendered edge that is the
// real edge position, far finer than a pixel.
//
// Where a layer borders a layer above it, it continues a little underneath (the coverage of the layers above counts
// as its own within TRAP pixels of it). Without that, two shapes that only touch would show a hairline of the
// background between them in every viewer; with full stacking (each layer as the union of all above) every outline
// would exist several times and edges would get coloured fringes.

import type { Quantized } from './quantize.ts';

export interface Contour {
    /** index into the palette */
    color: number;
    /** closed polyline x0,y0,x1,y1,… in pixel coordinates (pixel centres at .5); the inside is on the right */
    pts: Float32Array;
    /** signed area: positive = outline of a shape, negative = outline of a hole */
    area: number;
    /** length of the outline */
    length: number;
}

/** how far a layer continues underneath the layers above it (pixels) */
const TRAP = 1.5;
const REACH = 3;

/**
 * Where the edge lies between two neighbouring pixel centres with coverages v0 and v1 (0…255, one above and one
 * below a half), as a share of the way from the first to the second.
 * - A sharp edge (rendered drawing) lies inside one of the two pixels, the other is full or empty: its position is
 *   simply the covered length, v0 + v1 − ½ (in pixels, for the inside at the first pixel).
 * - A soft edge (scan, blur) is a ramp over both pixels: linear interpolation.
 * In between the two are mixed by how far both pixels are from full / empty.
 */
function cross(v0: number, v1: number): number {
    const hi = Math.max(v0, v1) / 255, lo = Math.min(v0, v1) / 255;
    const linear = (0.5 - hi) / (lo - hi), sharp = Math.min(1, Math.max(0, hi + lo - 0.5));
    const w = Math.min(1, Math.min(1 - hi, lo) / 0.1);
    const s = w * linear + (1 - w) * sharp;
    return v0 > v1 ? s : 1 - s;
}

/** stacking order: palette indices from bottom to top (by area, largest first) */
export function stackOrder(q: Quantized): number[] {
    return [...Array(q.count).keys()].sort((x, y) => q.area[y] - q.area[x]);
}

/**
 * Outlines of all layers except the bottom one (the background – it is the page itself).
 * `skip`: called now and then; returning true stops (a newer request waits).
 */
export function traceContours(q: Quantized, order: number[], skip?: () => boolean): Contour[] | null {
    const { width: w, height: h, a, b, t } = q;
    const rank = new Uint16Array(q.count);
    order.forEach((c, i) => { rank[c] = i; });
    const W2 = w + 2;
    // per layer: coverage cache and which cells are already looked at (stamp = layer number)
    const field = new Uint8Array(w * h), fieldStamp = new Uint16Array(w * h), cellStamp = new Uint16Array(W2 * (h + 2));
    // boundary pixels: a mix, or a neighbour of another colour, or at the picture's border
    const boundary: number[][] = Array.from({ length: q.count }, () => []);
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const p = y * w + x, c = a[p];
            if (t[p]) { boundary[c].push(p); boundary[b[p]].push(p); continue; }
            if (x === 0 || y === 0 || x === w - 1 || y === h - 1
                || a[p - 1] !== c || a[p + 1] !== c || a[p - w] !== c || a[p + w] !== c
                || t[p - 1] || t[p + 1] || t[p - w] || t[p + w]
                || a[p - w - 1] !== c || a[p - w + 1] !== c || a[p + w - 1] !== c || a[p + w + 1] !== c) boundary[c].push(p);
        }
    }
    const dist = new Float32Array((2 * REACH + 1) ** 2);
    for (let dy = -REACH; dy <= REACH; dy++) for (let dx = -REACH; dx <= REACH; dx++) dist[(dy + REACH) * (2 * REACH + 1) + dx + REACH] = Math.hypot(dx, dy);

    const out: Contour[] = [];
    for (let layer = 1; layer < order.length; layer++) {
        if (skip?.()) return null;
        const color = order[layer], stamp = layer;
        const cov = (p: number) => (a[p] === color ? 255 - t[p] : 0) + (t[p] && b[p] === color ? t[p] : 0);
        const above = (p: number) => (rank[a[p]] > layer ? 255 - t[p] : 0) + (t[p] && rank[b[p]] > layer ? t[p] : 0);
        /** coverage of the layer at a pixel, including the part underneath the layers above (0…255) */
        const value = (x: number, y: number): number => {
            if (x < 0 || y < 0 || x >= w || y >= h) return 0;
            const p = y * w + x;
            if (fieldStamp[p] === stamp) return field[p];
            let v = cov(p);
            // only where nothing of a layer below is in the pixel: the soft edge of the layer above stays its own
            const up = v < 255 && v + above(p) === 255 ? 255 - v : 0;
            if (up) {
                // how close is the layer? (its coverage, falling off with the distance)
                let near = 0;
                const y0 = Math.max(0, y - REACH), y1 = Math.min(h - 1, y + REACH), x0 = Math.max(0, x - REACH), x1 = Math.min(w - 1, x + REACH);
                for (let yy = y0; yy <= y1 && near < 1; yy++) {
                    for (let xx = x0; xx <= x1; xx++) {
                        const c = cov(yy * w + xx);
                        if (!c) continue;
                        const d = c / 255 + TRAP - dist[(yy - y + REACH) * (2 * REACH + 1) + xx - x + REACH];
                        if (d > near) { near = d; if (near >= 1) break; }
                    }
                }
                if (near > 0) v = Math.min(255, v + Math.round(up * Math.min(1, near)));
            }
            field[p] = v;
            fieldStamp[p] = stamp;
            return v;
        };

        // segments of the outline, one per cell crossing: from edge → to edge, position of the "from" crossing
        let from = new Int32Array(1024), to = new Int32Array(1024), px = new Float32Array(1024), py = new Float32Array(1024), segs = 0;
        const THR = 127.5;
        const H = (x: number, y: number) => ((y + 1) * W2 + x + 1) * 2, V = (x: number, y: number) => ((y + 1) * W2 + x + 1) * 2 + 1;
        const add = (x: number, y: number, e1: number, e2: number, tl: number, tr: number, br: number, bl: number) => {
            if (segs === from.length) {
                const grow = <T extends Int32Array | Float32Array>(arr: T): T => { const n = new (arr.constructor as any)(arr.length * 2); n.set(arr); return n; };
                from = grow(from); to = grow(to); px = grow(px); py = grow(py);
            }
            // edges: 0 top, 1 right, 2 bottom, 3 left
            const id = (e: number) => (e === 0 ? H(x, y) : e === 1 ? V(x + 1, y) : e === 2 ? H(x, y + 1) : V(x, y));
            from[segs] = id(e1); to[segs] = id(e2);
            if (e1 === 0) { px[segs] = x + 0.5 + cross(tl, tr); py[segs] = y + 0.5; }
            else if (e1 === 1) { px[segs] = x + 1.5; py[segs] = y + 0.5 + cross(tr, br); }
            else if (e1 === 2) { px[segs] = x + 0.5 + cross(bl, br); py[segs] = y + 1.5; }
            else { px[segs] = x + 0.5; py[segs] = y + 0.5 + cross(tl, bl); }
            segs++;
        };
        // cells still to look at: the outline is followed from cell to cell, so every outline that is started is closed
        const todo: number[] = [];
        const cell = (ci: number) => {
            if (cellStamp[ci] === stamp) return;
            cellStamp[ci] = stamp;
            const x = ci % W2 - 1, y = (ci - x - 1) / W2 - 1;
            if (x >= w || y >= h) return;
            const tl = value(x, y), tr = value(x + 1, y), br = value(x + 1, y + 1), bl = value(x, y + 1);
            const code = (tl > THR ? 1 : 0) | (tr > THR ? 2 : 0) | (br > THR ? 4 : 0) | (bl > THR ? 8 : 0);
            if (code === 0 || code === 15) return;
            const s = (e1: number, e2: number) => {
                add(x, y, e1, e2, tl, tr, br, bl);
                for (const e of [e1, e2]) todo.push(e === 0 ? ci - W2 : e === 1 ? ci + 1 : e === 2 ? ci + W2 : ci - 1);
            };
            switch (code) {
                case 1: s(0, 3); break;
                case 2: s(1, 0); break;
                case 3: s(1, 3); break;
                case 4: s(2, 1); break;
                case 6: s(2, 0); break;
                case 7: s(2, 3); break;
                case 8: s(3, 2); break;
                case 9: s(0, 2); break;
                case 11: s(1, 2); break;
                case 12: s(3, 1); break;
                case 13: s(0, 1); break;
                case 14: s(3, 0); break;
                case 5: if (tl + tr + br + bl > 4 * THR) { s(0, 1); s(2, 3); } else { s(0, 3); s(2, 1); } break;
                case 10: if (tl + tr + br + bl > 4 * THR) { s(3, 0); s(1, 2); } else { s(1, 0); s(3, 2); } break;
            }
        };
        for (const p of boundary[color]) {
            const x = p % w, y = (p - x) / w;
            // layers above close by: the outline may run underneath them, up to REACH away
            let wide = false;
            for (let yy = Math.max(0, y - 1); yy <= Math.min(h - 1, y + 1) && !wide; yy++) {
                for (let xx = Math.max(0, x - 1); xx <= Math.min(w - 1, x + 1); xx++) if (above(yy * w + xx)) { wide = true; break; }
            }
            const r = wide ? REACH : 1;
            for (let yy = Math.max(-1, y - r); yy <= Math.min(h - 1, y + r - 1); yy++) {
                for (let xx = Math.max(-1, x - r); xx <= Math.min(w - 1, x + r - 1); xx++) cell((yy + 1) * W2 + xx + 1);
            }
            while (todo.length) cell(todo.pop()!);
        }
        // link the segments into closed outlines
        const start = new Map<number, number>();
        for (let s = 0; s < segs; s++) start.set(from[s], s);
        const done = new Uint8Array(segs);
        for (let s0 = 0; s0 < segs; s0++) {
            if (done[s0]) continue;
            const pts: number[] = [];
            let s: number | undefined = s0;
            while (s !== undefined && !done[s]) {
                done[s] = 1;
                pts.push(px[s], py[s]);
                s = start.get(to[s]);
            }
            if (s !== s0 || pts.length < 6) continue;   // open (cannot happen on a complete field) or degenerate
            let area = 0, length = 0;
            for (let i = 0, n = pts.length; i < n; i += 2) {
                const j = (i + 2) % n;
                area += pts[i] * pts[j + 1] - pts[j] * pts[i + 1];
                length += Math.hypot(pts[j] - pts[i], pts[j + 1] - pts[i + 1]);
            }
            out.push({ color, pts: Float32Array.from(pts), area: area / 2, length });
        }
    }
    return out;
}

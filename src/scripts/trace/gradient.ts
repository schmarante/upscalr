// Tracer, between colours and outlines (docs/trace.md "Verläufe"): gradients.
//
// A palette turns a gradient into bands – a blue pot becomes five stripes of blue with ragged borders. But between
// two such bands the picture has no edge at all: the colour only drifts on. That is the test used here:
//
// 1. Areas: connected pixels of the same palette colour.
// 2. For every border between two areas: is it soft? Soft = on average the pixels across it hardly differ (a real
//    edge jumps).
// 3. Areas with a mostly soft border between them are joined – as long as the joined area still follows one
//    gradient (its colours lie on a plane); otherwise neighbouring gradients would grow into one blob.
// 4. A joined area that spans several palette colours is tried as a linear gradient: a plane is fitted to each
//    colour channel (least squares), the common direction gives the axis, the mean colours along the axis give the
//    stops. If that reproduces the pixels well, the area becomes one paint of its own – one shape with a gradient
//    instead of many bands. If not (a photo-like texture, a radial glow), it stays as it was.
// 5. Tiny areas with a soft border (a few stray pixels of the neighbouring tone) take the colour of the area they
//    sit in – that calms the ragged borders between similar colours, gradient or not.
//
// Pure functions – no DOM, testable in Node.

import type { Quantized } from './quantize.ts';

export interface Gradient {
    /** axis in pixel coordinates: colour of the first stop at (x1, y1), of the last at (x2, y2) */
    x1: number; y1: number; x2: number; y2: number;
    stops: { offset: number; color: [number, number, number] }[];
}

/** a soft border: across it the colour differs on average at most by this (RGB distance) – an edge jumps more */
const STEP = 6;
/** two areas are joined when at least this share of their border is soft (and at least MIN_SOFT pixels) */
const SOFT_SHARE = 0.7, MIN_SOFT = 3;
/** a gradient needs at least this many pixels, this much colour change along its axis, and may miss the pixels by at most FIT (RMS, RGB) */
const MIN_PIXELS = 150, MIN_RANGE = 18, FIT = 11;
/** two areas are only joined while their pixels together stay this close to one plane per colour channel (RMS, RGB) */
const PLANE = 11;
/** stops along the axis before thinning out */
const BINS = 16;
/** areas up to this size with a soft border are absorbed by their neighbour */
const STRAY = 24;
/** at most this many gradients (the largest) – every one is a layer of its own */
const MAX_GRADIENTS = 4000;

/**
 * Finds gradients. Returns the picture in "paints": the palette colours first, then one paint per gradient –
 * `q.a` / `q.b` then hold paint numbers, `gradients[i]` belongs to paint `palette colours + i`.
 * Without anything soft in the picture (a line drawing) `q` comes back unchanged.
 */
export function detectGradients(rgba: Uint8ClampedArray | Uint8Array, lut: Uint8Array, q: Quantized): { q: Quantized; gradients: Gradient[] } {
    const { width: w, height: h, t } = q;
    const n = w * h, colors = q.count;
    // dominant palette colour of every pixel
    const L = new Uint8Array(n);
    for (let p = 0; p < n; p++) L[p] = t[p] < 128 ? q.a[p] : q.b[p];
    const dist = (i: number, j: number) => Math.hypot(lut[rgba[i * 4]] - lut[rgba[j * 4]], lut[rgba[i * 4 + 1]] - lut[rgba[j * 4 + 1]], lut[rgba[i * 4 + 2]] - lut[rgba[j * 4 + 2]]);
    // Anything soft at all? (a rendered line drawing has none – then nothing below is worth its time.) The same
    // pass measures the noise: how much neighbouring pixels of one colour differ.
    let softCount = 0, noiseSum = 0, noiseN = 0;
    for (let y = 0; y < h; y++) {
        for (let x = 0; x + 1 < w; x++) {
            const p = y * w + x;
            if (t[p] || t[p + 1]) continue;
            const d = dist(p, p + 1);
            if (L[p + 1] !== L[p]) { if (d <= 3 * STEP) softCount++; } else if ((x & 3) === 0) { noiseSum += d * d; noiseN++; }
        }
    }
    if (softCount < 20) return { q, gradients: [] };
    // per pixel, RGB distance (a difference of two pixels carries the noise twice)
    const noise = Math.sqrt(noiseSum / Math.max(1, noiseN) / 2);
    const plane = Math.max(PLANE, 2.2 * noise), fit = Math.max(FIT, 2.6 * noise);

    // 1. areas (flood fill)
    const area = new Int32Array(n).fill(-1);
    const areaColor: number[] = [], areaSize: number[] = [];
    const stack = new Int32Array(n);
    for (let p0 = 0; p0 < n; p0++) {
        if (area[p0] >= 0) continue;
        const id = areaColor.length, c = L[p0];
        let top = 0, size = 0;
        stack[top++] = p0; area[p0] = id;
        while (top) {
            const p = stack[--top], x = p % w;
            size++;
            if (x > 0 && area[p - 1] < 0 && L[p - 1] === c) { area[p - 1] = id; stack[top++] = p - 1; }
            if (x < w - 1 && area[p + 1] < 0 && L[p + 1] === c) { area[p + 1] = id; stack[top++] = p + 1; }
            if (p >= w && area[p - w] < 0 && L[p - w] === c) { area[p - w] = id; stack[top++] = p - w; }
            if (p + w < n && area[p + w] < 0 && L[p + w] === c) { area[p + w] = id; stack[top++] = p + w; }
        }
        areaColor.push(c); areaSize.push(size);
    }
    const areas = areaColor.length;

    // 2. borders per pair of areas: length, length without edge pixels, and the colour difference across (summed,
    //    from the lower to the higher area number). Soft = hardly any edge pixels and, on average, no jump: the
    //    average over the whole border is steady against noise, a single pair of pixels is not.
    const borders = new Map<number, Float64Array>();
    const count = (p: number, o: number) => {
        const a1 = area[p], a2 = area[p + o];
        if (a1 === a2) return;
        const key = a1 < a2 ? a1 * areas + a2 : a2 * areas + a1;
        let e = borders.get(key);
        if (!e) borders.set(key, e = new Float64Array(5));
        e[0]++;
        if (t[p] || t[p + o]) return;
        e[1]++;
        const sign = a1 < a2 ? 1 : -1, i = p * 4, j = (p + o) * 4;
        e[2] += sign * (lut[rgba[j]] - lut[rgba[i]]); e[3] += sign * (lut[rgba[j + 1]] - lut[rgba[i + 1]]); e[4] += sign * (lut[rgba[j + 2]] - lut[rgba[i + 2]]);
    };
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const p = y * w + x;
            if (x + 1 < w) count(p, 1);
            if (y + 1 < h) count(p, w);
        }
    }

    // 3. Join areas across mostly soft borders – but only while the joined area still follows one gradient: a
    //    plane per colour channel fits its pixels (two leaves whose dark ends touch softly do not become one blob).
    //    The plane fit needs only sums over the pixels, and sums of two areas add up – so the test is cheap.
    //    Sums per area: n, x, y, xx, xy, yy, then per channel c, cx, cy, cc.
    const N = 18;
    const sums = new Float64Array(areas * N);
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const p = y * w + x;
            if (t[p]) continue;
            const o = area[p] * N;
            sums[o]++; sums[o + 1] += x; sums[o + 2] += y; sums[o + 3] += x * x; sums[o + 4] += x * y; sums[o + 5] += y * y;
            for (let c = 0; c < 3; c++) { const v = lut[rgba[p * 4 + c]], q2 = o + 6 + c * 4; sums[q2] += v; sums[q2 + 1] += v * x; sums[q2 + 2] += v * y; sums[q2 + 3] += v * v; }
        }
    }
    const both = new Float64Array(N);
    /** how far the pixels of two areas together are from one plane per channel (RMS, RGB) */
    const planeMiss = (i: number, j: number): number => {
        for (let q2 = 0; q2 < N; q2++) both[q2] = sums[i * N + q2] + sums[j * N + q2];
        const m = both[0];
        if (m < 1) return 0;
        const mx = both[1] / m, my = both[2] / m;
        const sxx = both[3] - m * mx * mx, sxy = both[4] - m * mx * my, syy = both[5] - m * my * my;
        const det = sxx * syy - sxy * sxy;
        let rss = 0;
        for (let c = 0; c < 3; c++) {
            const q2 = 6 + c * 4, mc = both[q2] / m;
            const scx = both[q2 + 1] - m * mc * mx, scy = both[q2 + 2] - m * mc * my, scc = both[q2 + 3] - m * mc * mc;
            // (pixels in a row or too few: no plane – the flat colour must do)
            rss += det > 1e-3 * m * m ? scc - ((scx * syy - scy * sxy) * scx + (scy * sxx - scx * sxy) * scy) / det : scc;
        }
        return Math.sqrt(Math.max(0, rss) / m);
    };
    const parent = new Int32Array(areas).map((_, i) => i);
    const find = (i: number): number => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
    const strayInto = new Int32Array(areas).fill(-1), strayLen = new Int32Array(areas);
    const links: [number, number, number][] = [];
    for (const [key, e] of borders) {
        const total = e[0], softLen = e[1];
        // (the average of few pixels is itself noisy: allow for that)
        if (softLen < MIN_SOFT || softLen < SOFT_SHARE * total || Math.hypot(e[2], e[3], e[4]) / softLen > STEP + 3 * noise * Math.sqrt(2 / softLen)) continue;
        const a1 = Math.floor(key / areas), a2 = key % areas;
        links.push([softLen, a1, a2]);
        for (const [s2, o] of [[a1, a2], [a2, a1]]) {
            if (areaSize[s2] <= STRAY && areaSize[o] > areaSize[s2] && softLen > strayLen[s2]) { strayLen[s2] = softLen; strayInto[s2] = o; }
        }
    }
    // longest soft borders first; twice, since a join can make another one fit
    links.sort((x, y) => y[0] - x[0]);
    for (let round = 0; round < 2; round++) {
        for (const [, a1, a2] of links) {
            const r1 = find(a1), r2 = find(a2);
            if (r1 === r2 || planeMiss(r1, r2) > plane) continue;
            for (let q2 = 0; q2 < N; q2++) sums[r2 * N + q2] += sums[r1 * N + q2];
            parent[r1] = r2;
        }
    }

    // 4. candidates: joined areas of several palette colours, large enough
    const groupSize = new Float64Array(areas), groupFirst = new Int32Array(areas).fill(-1), groupMixed = new Uint8Array(areas);
    for (let i = 0; i < areas; i++) {
        const g = find(i);
        groupSize[g] += areaSize[i];
        if (groupFirst[g] < 0) groupFirst[g] = areaColor[i];
        else if (groupFirst[g] !== areaColor[i]) groupMixed[g] = 1;
    }
    const cand: number[] = [];
    for (let g = 0; g < areas; g++) if (groupMixed[g] && groupSize[g] >= MIN_PIXELS) cand.push(g);
    cand.sort((x, y) => groupSize[y] - groupSize[x]);
    cand.length = Math.min(cand.length, MAX_GRADIENTS);
    const slot = new Int32Array(areas).fill(-1);
    cand.forEach((g, i) => { slot[g] = i; });
    const k = cand.length;
    const slotOf = (p: number) => slot[find(area[p])];

    // plane per colour channel: sums for the normal equations (pure pixels only – edge pixels belong half to the neighbour)
    const S = new Float64Array(k * 15);   // n, x, y, xx, xy, yy, then per channel: c, cx, cy
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const p = y * w + x;
            if (t[p]) continue;
            const s = slotOf(p);
            if (s < 0) continue;
            const o = s * 15;
            S[o]++; S[o + 1] += x; S[o + 2] += y; S[o + 3] += x * x; S[o + 4] += x * y; S[o + 5] += y * y;
            for (let c = 0; c < 3; c++) { const v = lut[rgba[p * 4 + c]]; S[o + 6 + c * 3] += v; S[o + 7 + c * 3] += v * x; S[o + 8 + c * 3] += v * y; }
        }
    }
    // axis: the common direction of the three channel slopes; centre of the area
    const ax = new Float64Array(k * 4);   // dx, dy, centre x, centre y
    const ok = new Uint8Array(k);
    for (let s = 0; s < k; s++) {
        const o = s * 15, m = S[o];
        if (m < MIN_PIXELS / 2) continue;
        const mx = S[o + 1] / m, my = S[o + 2] / m;
        const sxx = S[o + 3] / m - mx * mx, sxy = S[o + 4] / m - mx * my, syy = S[o + 5] / m - my * my;
        const det = sxx * syy - sxy * sxy;
        if (det < 1e-6) continue;
        let gxx = 0, gxy = 0, gyy = 0;
        for (let c = 0; c < 3; c++) {
            const mc = S[o + 6 + c * 3] / m, cx = S[o + 7 + c * 3] / m - mc * mx, cy = S[o + 8 + c * 3] / m - mc * my;
            const gx = (cx * syy - cy * sxy) / det, gy = (cy * sxx - cx * sxy) / det;
            gxx += gx * gx; gxy += gx * gy; gyy += gy * gy;
        }
        const ang = 0.5 * Math.atan2(2 * gxy, gxx - gyy);
        ax.set([Math.cos(ang), Math.sin(ang), mx, my], s * 4);
        ok[s] = 1;
    }
    // extent along the axis, then mean colours in BINS steps along it
    const lo = new Float64Array(k).fill(Infinity), hi = new Float64Array(k).fill(-Infinity);
    const along = (s: number, x: number, y: number) => (x - ax[s * 4 + 2]) * ax[s * 4] + (y - ax[s * 4 + 3]) * ax[s * 4 + 1];
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const p = y * w + x;
        if (t[p]) continue;
        const s = slotOf(p);
        if (s < 0 || !ok[s]) continue;
        const v = along(s, x, y);
        if (v < lo[s]) lo[s] = v;
        if (v > hi[s]) hi[s] = v;
    }
    const bins = new Float64Array(k * BINS * 4);
    const binOf = (s: number, x: number, y: number) => Math.min(BINS - 1, Math.floor(((along(s, x, y) - lo[s]) / (hi[s] - lo[s] || 1)) * BINS));
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const p = y * w + x;
        if (t[p]) continue;
        const s = slotOf(p);
        if (s < 0 || !ok[s]) continue;
        const o = (s * BINS + binOf(s, x, y)) * 4;
        bins[o]++; bins[o + 1] += lut[rgba[p * 4]]; bins[o + 2] += lut[rgba[p * 4 + 1]]; bins[o + 3] += lut[rgba[p * 4 + 2]];
    }
    // stops (bin centres with pixels), then how well they reproduce the pixels
    const stops: { offset: number; color: [number, number, number] }[][] = [];
    for (let s = 0; s < k; s++) {
        const list: { offset: number; color: [number, number, number] }[] = [];
        if (ok[s]) for (let i = 0; i < BINS; i++) {
            const o = (s * BINS + i) * 4;
            if (bins[o] >= 3) list.push({ offset: (i + 0.5) / BINS, color: [bins[o + 1] / bins[o], bins[o + 2] / bins[o], bins[o + 3] / bins[o]] });
        }
        stops.push(list);
        if (list.length < 2) ok[s] = 0;
    }
    const colorAt = (s: number, f: number, out: Float64Array) => {
        const list = stops[s];
        let i = 0;
        while (i + 2 < list.length && list[i + 1].offset < f) i++;
        const a1 = list[i], b1 = list[i + 1];
        const u = Math.max(0, Math.min(1, (f - a1.offset) / (b1.offset - a1.offset)));
        for (let c = 0; c < 3; c++) out[c] = a1.color[c] + u * (b1.color[c] - a1.color[c]);
    };
    const err = new Float64Array(k), errN = new Float64Array(k), tmp = new Float64Array(3);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const p = y * w + x;
        if (t[p]) continue;
        const s = slotOf(p);
        if (s < 0 || !ok[s]) continue;
        colorAt(s, (along(s, x, y) - lo[s]) / (hi[s] - lo[s] || 1), tmp);
        err[s] += (tmp[0] - lut[rgba[p * 4]]) ** 2 + (tmp[1] - lut[rgba[p * 4 + 1]]) ** 2 + (tmp[2] - lut[rgba[p * 4 + 2]]) ** 2;
        errN[s]++;
    }
    const gradients: Gradient[] = [];
    const paintOfSlot = new Int32Array(k).fill(-1);
    for (let s = 0; s < k; s++) {
        if (!ok[s]) continue;
        const list = stops[s], first = list[0].color, last = list[list.length - 1].color;
        if (Math.hypot(first[0] - last[0], first[1] - last[1], first[2] - last[2]) < MIN_RANGE) continue;
        if (Math.sqrt(err[s] / errN[s]) > fit) continue;
        // thin out: a stop that lies on the line between its neighbours says nothing
        const kept = [list[0]];
        for (let i = 1; i + 1 < list.length; i++) {
            const a1 = kept[kept.length - 1], b1 = list[i + 1], u = (list[i].offset - a1.offset) / (b1.offset - a1.offset);
            if ([0, 1, 2].some(c => Math.abs(a1.color[c] + u * (b1.color[c] - a1.color[c]) - list[i].color[c]) > 3)) kept.push(list[i]);
        }
        kept.push(list[list.length - 1]);
        // the axis from the first to the last stop (offsets 0…1 between them)
        const f0 = kept[0].offset, f1 = kept[kept.length - 1].offset, len = hi[s] - lo[s];
        const at = (f: number): [number, number] => [ax[s * 4 + 2] + (lo[s] + f * len) * ax[s * 4], ax[s * 4 + 3] + (lo[s] + f * len) * ax[s * 4 + 1]];
        const p1 = at(f0), p2 = at(f1);
        paintOfSlot[s] = colors + gradients.length;
        gradients.push({
            x1: p1[0], y1: p1[1], x2: p2[0], y2: p2[1],
            stops: kept.map(st => ({ offset: (st.offset - f0) / (f1 - f0), color: st.color.map(Math.round) as [number, number, number] })),
        });
    }

    // 5. stray pixels: tiny areas with a soft border take their neighbour's colour (unless they are part of a gradient)
    const recolor = new Int32Array(areas).fill(-1);
    let strays = 0;
    for (let i = 0; i < areas; i++) {
        if (strayInto[i] < 0) continue;
        const s = slot[find(i)];
        if (s >= 0 && paintOfSlot[s] >= 0) continue;
        recolor[i] = areaColor[strayInto[i]];
        strays++;
    }
    if (!gradients.length && !strays) return { q, gradients };

    // the picture in paints
    const paints = colors + gradients.length;
    const pa = new Uint16Array(n), pb = new Uint16Array(n), pt = new Uint8Array(n);
    const paintAt = (p: number): number => {
        const i = area[p];
        if (recolor[i] >= 0) return recolor[i];
        const s = slot[find(i)];
        return s >= 0 && paintOfSlot[s] >= 0 ? paintOfSlot[s] : L[p];
    };
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const p = y * w + x;
            const mine = paintAt(p);
            if (!t[p]) { pa[p] = pb[p] = mine; continue; }
            // the other colour of an edge pixel: the paint of a neighbour that has that colour
            const otherColor = t[p] < 128 ? q.b[p] : q.a[p], share = t[p] < 128 ? t[p] : 255 - t[p];
            let other = -1;
            for (let r = 1; r <= 2 && other < 0; r++) {
                for (let yy = Math.max(0, y - r); yy <= Math.min(h - 1, y + r) && other < 0; yy++) {
                    for (let xx = Math.max(0, x - r); xx <= Math.min(w - 1, x + r); xx++) {
                        const o2 = yy * w + xx;
                        if (L[o2] === otherColor) { other = paintAt(o2); break; }
                    }
                }
            }
            if (other < 0) other = otherColor;
            if (other === mine) { pa[p] = pb[p] = mine; continue; }
            pa[p] = mine; pb[p] = other; pt[p] = share;
        }
    }
    // colour of a paint (for lists and as a flat stand-in): the palette colour, or the middle of the gradient
    const palette = new Uint8Array(paints * 3);
    palette.set(q.palette);
    gradients.forEach((g, i) => {
        const mid = [0, 1, 2].map(c => Math.round(g.stops.reduce((sum, st) => sum + st.color[c], 0) / g.stops.length));
        palette.set(mid, (colors + i) * 3);
    });
    const areaOf = new Float64Array(paints);
    for (let p = 0; p < n; p++) { areaOf[pa[p]] += 255 - pt[p]; areaOf[pb[p]] += pt[p]; }
    for (let c = 0; c < paints; c++) areaOf[c] /= 255;
    return { q: { width: w, height: h, palette, count: paints, a: pa, b: pb, t: pt, area: areaOf }, gradients };
}

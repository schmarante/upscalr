// Tracer, step 1 (docs/trace.md): reduce the picture to a few colours – with sub-pixel edges.
//
// A drawing that was rendered or scanned has soft edges: the pixels between a blue line and the white paper are
// light blue. Giving each pixel simply its nearest colour would make edges jagged and invent in-between colours
// (a grey seam around every black line). Instead every pixel is described as a mix of at most two palette colours:
// `a`, `b` and the share `t` of `b`. Along an edge that share is the coverage – the contour is later placed where
// it crosses one half (contour.ts), which puts it between the pixels where the edge really is.
//
// Pure functions on RGBA bytes – no DOM, testable in Node.

export interface Quantized {
    width: number;
    height: number;
    /** palette colours, RGB bytes */
    palette: Uint8Array;
    /** number of palette colours */
    count: number;
    /** per pixel: first colour, second colour, share of the second (0…255; 0 = only the first);
     *  after gradient.ts the numbers are paints (palette colours, then gradients) – there can be more than 255 */
    a: Uint8Array | Uint16Array;
    b: Uint8Array | Uint16Array;
    t: Uint8Array;
    /** area per colour in pixels */
    area: Float64Array;
}

/** two neighbours differ at least this much (sum of squares over RGB) to have an edge between them */
const EDGE2 = 40 * 40;
/** a pixel this close (squared) to the line between its two neighbours' colours is a blend of them */
const OFF2 = 44 * 44;
/** a pixel farther than this (squared) from its palette colour is looked at again as a mix */
const FAR2 = 36 * 36;
/** palette colours closer than MERGE (RGB distance) are one colour; closer than MERGE_TINT unless the less
 *  frequent one has at least AREA_SHARE of its pixels inside areas */
const MERGE = 16, MERGE_TINT = 26, AREA_SHARE = 0.5;
/** a colour with less than RIM_CORE of its pixels inside areas, closer than RIM to a more frequent colour, is its rim */
const RIM = 60, RIM_CORE = 0.03;
/** neighbours this close (squared) have the same colour */
const CORE2 = 20 * 20;
/** a thin line (or a thin gap) is kept from this width on (pixels) */
const SEEN = 0.25;
/** … and continues through pieces down to this width, as long as they hang on a piece that is clearly there */
const FAINT = 0.08;
/** share (0…255) below which a colour counts as absent from a pixel */
const GONE = 32;
/** weight of the distance between the two colours of a mix when choosing among mixes */
const NEAR = 0.01;
/** softenBorders: a pure pixel gets a share of its neighbour's colour from this share on */
const SOFTEN = 0.08;
/** for a thin line: a less frequent colour must fit better by this (squared RGB distance) to be chosen */
const CLEARLY = 8 * 8;
/** share (0…255) from which a pixel counts as full */
const FULL = 224;
/** a speck has at most this many pixels */
const SPECK = 40;
/** a pixel this close (squared) to a palette colour has exactly that colour */
const EXACT2 = 12 * 12;

/** contrast as a lookup table: 1 = unchanged, above 1 pushes values away from the middle */
export function contrastLut(contrast: number): Uint8Array {
    const lut = new Uint8Array(256);
    for (let i = 0; i < 256; i++) lut[i] = Math.max(0, Math.min(255, Math.round((i - 127.5) * contrast + 127.5)));
    return lut;
}

/** transparent pixels become white (in place) – a drawing without a background is a drawing on paper */
export function flattenAlpha(rgba: Uint8ClampedArray | Uint8Array) {
    for (let i = 0; i < rgba.length; i += 4) {
        const al = rgba[i + 3];
        if (al === 255) continue;
        const k = 255 - al;
        rgba[i] = (rgba[i] * al + 255 * k + 127) / 255;
        rgba[i + 1] = (rgba[i + 1] * al + 255 * k + 127) / 255;
        rgba[i + 2] = (rgba[i + 2] * al + 255 * k + 127) / 255;
        rgba[i + 3] = 255;
    }
}

/** pixel kinds from findBlends */
export const BLEND = 1, CORE = 2;

/**
 * Sorts the pixels:
 * - BLEND: its colour lies between the colours of two opposite neighbours that differ clearly (checked across, down
 *   and along both diagonals) – an edge pixel. It does not vote for the palette and gets its two colours from the
 *   surroundings.
 * - CORE: the same colour as its four neighbours – the inside of an area or of a line at least three pixels wide.
 * - 0: everything else (thin lines, corners).
 */
export function findBlends(rgba: Uint8ClampedArray | Uint8Array, w: number, h: number, lut: Uint8Array): Uint8Array {
    const blend = new Uint8Array(w * h);
    const offs = [1, w, w + 1, w - 1];
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const p = y * w + x, i = p * 4;
            const r = lut[rgba[i]], g = lut[rgba[i + 1]], bl = lut[rgba[i + 2]];
            let flat = x > 0 && y > 0 && x < w - 1 && y < h - 1;
            for (let d = 0; d < 2 && flat; d++) {
                for (const q of [p - offs[d], p + offs[d]]) {
                    const dr = lut[rgba[q * 4]] - r, dg = lut[rgba[q * 4 + 1]] - g, db = lut[rgba[q * 4 + 2]] - bl;
                    if (dr * dr + dg * dg + db * db > CORE2) flat = false;
                }
            }
            if (flat) { blend[p] = CORE; continue; }
            for (let d = 0; d < 4; d++) {
                if (d !== 1 && (x === 0 || x === w - 1)) continue;
                if (d !== 0 && (y === 0 || y === h - 1)) continue;
                const i1 = (p - offs[d]) * 4, i2 = (p + offs[d]) * 4;
                const r1 = lut[rgba[i1]], g1 = lut[rgba[i1 + 1]], b1 = lut[rgba[i1 + 2]];
                const dr = lut[rgba[i2]] - r1, dg = lut[rgba[i2 + 1]] - g1, db = lut[rgba[i2 + 2]] - b1;
                const len2 = dr * dr + dg * dg + db * db;
                if (len2 < EDGE2) continue;
                const er = r - r1, eg = g - g1, eb = bl - b1;
                const s = (er * dr + eg * dg + eb * db) / len2;
                if (s < 0.1 || s > 0.9) continue;
                if (er * er + eg * eg + eb * eb - s * s * len2 < OFF2) { blend[p] = BLEND; break; }
            }
        }
    }
    return blend;
}

/**
 * Palette of at most `max` colours from the pixels that are not blends: weighted k-means over a colour histogram,
 * started from colours far apart (so a few red letters get their own colour next to a page of white). Colours that
 * end up nearly equal are merged – `max` is an upper limit.
 *
 * In-between tones are dropped: a colour that lies between two more frequent ones and hardly occurs as an area
 * (no CORE pixels) is what a thin line or a thin gap looks like when it covers its pixels only partly – light blue
 * between two blue lines is paper, not a third colour. Such pixels become a mix of the two real colours (quantize).
 * Returns RGB bytes.
 */
export function buildPalette(rgba: Uint8ClampedArray | Uint8Array, w: number, h: number, lut: Uint8Array, kind: Uint8Array, max: number): Uint8Array {
    const BINS = 32768;
    const cnt = new Float64Array(BINS), core = new Float64Array(BINS), sr = new Float64Array(BINS), sg = new Float64Array(BINS), sb = new Float64Array(BINS);
    const n = w * h;
    let used = 0;
    for (let p = 0; p < n; p++) {
        if (kind[p] === BLEND) continue;
        const i = p * 4, r = lut[rgba[i]], g = lut[rgba[i + 1]], b = lut[rgba[i + 2]];
        const bin = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
        cnt[bin]++; sr[bin] += r; sg[bin] += g; sb[bin] += b;
        if (kind[p] === CORE) core[bin]++;
        used++;
    }
    if (!used) return new Uint8Array([255, 255, 255]);
    // bins in use: weight, mean colour; single stray pixels (compression noise) do not count
    const floor = Math.max(2, used * 2e-6);
    const idx: number[] = [];
    for (let i = 0; i < BINS; i++) if (cnt[i] >= floor) idx.push(i);
    if (!idx.length) for (let i = 0; i < BINS; i++) if (cnt[i]) idx.push(i);
    const m = idx.length;
    const wgt = new Float64Array(m), cor = new Float64Array(m), rgb = new Float64Array(m * 3);
    for (let j = 0; j < m; j++) {
        const i = idx[j];
        wgt[j] = cnt[i]; cor[j] = core[i];
        rgb[j * 3] = sr[i] / cnt[i]; rgb[j * 3 + 1] = sg[i] / cnt[i]; rgb[j * 3 + 2] = sb[i] / cnt[i];
    }
    const d2 = (x: Float64Array, i: number, y: Float64Array, j: number) => (x[i * 3] - y[j * 3]) ** 2 + (x[i * 3 + 1] - y[j * 3 + 1]) ** 2 + (x[i * 3 + 2] - y[j * 3 + 2]) ** 2;

    /** k-means with k colours → colours (RGB), weights, core weights; near-equal ones merged, in-between ones dropped */
    const cluster = (k: number) => {
        k = Math.min(k, m);
        // start: the most frequent colour, then repeatedly the one farthest from all chosen (frequent ones preferred)
        const cen = new Float64Array(k * 3);
        const dist = new Float64Array(m).fill(Infinity);
        let pick = 0;
        for (let j = 1; j < m; j++) if (wgt[j] > wgt[pick]) pick = j;
        for (let c = 0; c < k; c++) {
            cen.set(rgb.subarray(pick * 3, pick * 3 + 3), c * 3);
            let best = pick, bestScore = -1;
            for (let j = 0; j < m; j++) {
                const d = d2(rgb, j, cen, c);
                if (d < dist[j]) dist[j] = d;
                const score = dist[j] * wgt[j] ** 0.3;
                if (score > bestScore) { bestScore = score; best = j; }
            }
            pick = best;
        }
        const own = new Int32Array(m).fill(-1);
        const acc = new Float64Array(k * 5);
        for (let it = 0; it < 16; it++) {
            acc.fill(0);
            let moved = false;
            for (let j = 0; j < m; j++) {
                let best = 0, bd = Infinity;
                for (let c = 0; c < k; c++) { const d = d2(rgb, j, cen, c); if (d < bd) { bd = d; best = c; } }
                if (own[j] !== best) { own[j] = best; moved = true; }
                const o = best * 5;
                acc[o] += wgt[j]; acc[o + 1] += wgt[j] * rgb[j * 3]; acc[o + 2] += wgt[j] * rgb[j * 3 + 1]; acc[o + 3] += wgt[j] * rgb[j * 3 + 2]; acc[o + 4] += cor[j];
            }
            for (let c = 0; c < k; c++) if (acc[c * 5]) for (let q = 0; q < 3; q++) cen[c * 3 + q] = acc[c * 5 + 1 + q] / acc[c * 5];
            if (!moved) break;
        }
        // heaviest first; merge near-equal colours into the heavier one
        const order = [...Array(k).keys()].filter(c => acc[c * 5] > 0).sort((x, y) => acc[y * 5] - acc[x * 5]);
        const kept: { rgb: number[]; w: number; core: number }[] = [];
        for (const c of order) {
            const col = [cen[c * 3], cen[c * 3 + 1], cen[c * 3 + 2]];
            // near-equal: always one colour below MERGE; up to MERGE_TINT only a colour that mostly fills areas of
            // its own is kept apart (a shade of a leaf) – compression tints a flat colour in blotches with ragged
            // rims, those are the same colour
            const own = acc[c * 5 + 4] >= AREA_SHARE * acc[c * 5];
            const into = kept.find(o => Math.hypot(o.rgb[0] - col[0], o.rgb[1] - col[1], o.rgb[2] - col[2]) < (own ? MERGE : MERGE_TINT));
            if (into) {
                const sw = into.w + acc[c * 5];
                into.rgb = into.rgb.map((v, q) => (v * into.w + col[q] * acc[c * 5]) / sw);
                into.w = sw; into.core += acc[c * 5 + 4];
            } else kept.push({ rgb: col, w: acc[c * 5], core: acc[c * 5 + 4] });
        }
        // A colour that never fills an area (no core) and is a near neighbour of a more frequent one is that colour's
        // rim: compression overshoots at edges (a darker green around every green leaf). A thin outline in its own
        // colour is far from the others and stays.
        let dropped = 0;
        for (let i = kept.length - 1; i >= 1; i--) {
            const c = kept[i];
            if (c.core > RIM_CORE * c.w) continue;
            const into = kept.slice(0, i).find(o => Math.hypot(o.rgb[0] - c.rgb[0], o.rgb[1] - c.rgb[1], o.rgb[2] - c.rgb[2]) < RIM);
            if (into) { into.w += c.w; into.core += c.core; kept.splice(i, 1); dropped++; }
        }
        // drop in-between tones (lightest first; "between" two colours that are both more frequent)
        for (let i = kept.length - 1; i >= 2; i--) {
            const c = kept[i];
            if (c.core > 0.3 * c.w) continue;
            let between = false;
            for (let u = 0; u < i && !between; u++) {
                for (let v = u + 1; v < i; v++) {
                    const p1 = kept[u].rgb, p2 = kept[v].rgb;
                    const dr = p2[0] - p1[0], dg = p2[1] - p1[1], db = p2[2] - p1[2], len2 = dr * dr + dg * dg + db * db;
                    const er = c.rgb[0] - p1[0], eg = c.rgb[1] - p1[1], eb = c.rgb[2] - p1[2];
                    const s = (er * dr + eg * dg + eb * db) / len2;
                    if (s > 0.04 && s < 0.96 && er * er + eg * eg + eb * eb - s * s * len2 < OFF2) { between = true; break; }
                }
            }
            if (between) { kept.splice(i, 1); dropped++; }
        }
        return { kept, dropped };
    };

    // dropped colours leave room: ask for more until `max` real colours are found (or there are no more)
    let res = cluster(max);
    for (let extra = res.dropped, round = 0; res.kept.length < max && res.dropped && round < 4 && max + extra <= m; round++) {
        const next = cluster(max + extra);
        if (next.kept.length <= res.kept.length) break;
        res = next;
        extra += Math.max(1, max - res.kept.length);
    }
    const kept = res.kept.slice(0, max);
    // nearly white / nearly black snap to pure white / black (a second nearly-white – the grey veil compression lays
    // around shapes on white paper – is the same white)
    const list: number[][] = [];
    for (const c of kept) {
        let v = c.rgb.map(Math.round);
        if (Math.min(...v) >= 240) v = [255, 255, 255];
        else if (Math.max(...v) <= 8) v = [0, 0, 0];
        if (!list.some(o => o[0] === v[0] && o[1] === v[1] && o[2] === v[2])) list.push(v);
    }
    return Uint8Array.from(list.flat());
}

/**
 * Every pixel as a mix of two palette colours (see the top of the file).
 * - ordinary pixel: its nearest palette colour
 * - blend pixel: the best mix of two colours found among the ordinary pixels around it (1, then 2, then 3 pixels away)
 * - ordinary pixel far from every palette colour (a thin line or gap that covers its pixels only partly): the best
 *   mix of a colour around it with any palette colour; the line keeps its width (see below) – thin
 *   lines stay, two lines with a narrow gap stay two lines
 */
export function quantize(rgba: Uint8ClampedArray | Uint8Array, w: number, h: number, lut: Uint8Array, kind: Uint8Array, palette: Uint8Array): Quantized {
    const count = palette.length / 3, n = w * h;
    const a = new Uint8Array(n), b = new Uint8Array(n), t = new Uint8Array(n);
    // nearest palette colour for every 15-bit colour
    const nearest = new Uint8Array(32768);
    for (let i = 0; i < 32768; i++) {
        const r = ((i >> 10) << 3) + 4, g = (((i >> 5) & 31) << 3) + 4, bl = ((i & 31) << 3) + 4;
        let best = 0, bd = Infinity;
        for (let c = 0; c < count; c++) {
            const d = (r - palette[c * 3]) ** 2 + (g - palette[c * 3 + 1]) ** 2 + (bl - palette[c * 3 + 2]) ** 2;
            if (d < bd) { bd = d; best = c; }
        }
        nearest[i] = best;
    }
    const far = new Uint8Array(n);
    for (let p = 0; p < n; p++) {
        const i = p * 4, r = lut[rgba[i]], g = lut[rgba[i + 1]], bl = lut[rgba[i + 2]];
        const c = nearest[((r >> 3) << 10) | ((g >> 3) << 5) | (bl >> 3)];
        a[p] = b[p] = c;
        if (kind[p] !== BLEND) {
            const dr = r - palette[c * 3], dg = g - palette[c * 3 + 1], db = bl - palette[c * 3 + 2];
            if (dr * dr + dg * dg + db * db > FAR2) far[p] = 1;
        }
    }
    // Specks: a few pixels of a colour that lies between the colour around them and another one, without any area
    // of that colour – e.g. grey pixels in a narrow white gap between two black shapes. They are a mix, not grey.
    const own = new Uint8Array(n);   // speck pixel: 1 + the colour around the speck (it must not keep its nearest colour)
    {
        // via[k * count + a]: the colour b for which k lies between a and b (or 255)
        const via = new Uint8Array(count * count).fill(255);
        for (let k = 0; k < count; k++) for (let c1 = 0; c1 < count; c1++) {
            let best = OFF2;
            for (let c2 = 0; c2 < count; c2++) {
                if (c1 === k || c2 === k || c1 === c2) continue;
                const r1 = palette[c1 * 3], g1 = palette[c1 * 3 + 1], b1 = palette[c1 * 3 + 2];
                const dr = palette[c2 * 3] - r1, dg = palette[c2 * 3 + 1] - g1, db = palette[c2 * 3 + 2] - b1, len2 = dr * dr + dg * dg + db * db;
                const er = palette[k * 3] - r1, eg = palette[k * 3 + 1] - g1, eb = palette[k * 3 + 2] - b1;
                const sh = (er * dr + eg * dg + eb * db) / len2, off = er * er + eg * eg + eb * eb - sh * sh * len2;
                if (sh > 0.15 && sh < 0.85 && off < best) { best = off; via[k * count + c1] = c2; }
            }
        }
        // only towards a colour that really occurs as an area: a rare colour without any area (the darkest pixels
        // of thin lines, say) must not turn the lines and letters next to it into "mixes"
        const total = new Float64Array(count), inArea = new Float64Array(count);
        for (let p = 0; p < n; p++) { if (kind[p] === BLEND) continue; total[a[p]]++; if (kind[p] === CORE) inArea[a[p]]++; }
        for (let k = 0; k < count; k++) for (let c1 = 0; c1 < count; c1++) {
            const c2 = via[k * count + c1];
            if (c2 !== 255 && inArea[c2] < RIM_CORE * 10 * total[c2]) via[k * count + c1] = 255;
        }
        const mark = new Int32Array(n).fill(-1);
        const queue = new Int32Array(SPECK + 9);
        const around = new Int32Array(count);
        for (let p0 = 0; p0 < n; p0++) {
            if (kind[p0] !== 0 || far[p0] || mark[p0] >= 0) continue;
            const k = a[p0];
            let size = 0, small = true;
            around.fill(0);
            queue[size++] = p0; mark[p0] = p0;
            for (let head = 0; head < size && small; head++) {
                const p = queue[head], x = p % w, y = (p - x) / w;
                for (let yy = Math.max(0, y - 1); yy <= Math.min(h - 1, y + 1) && small; yy++) {
                    for (let xx = Math.max(0, x - 1); xx <= Math.min(w - 1, x + 1); xx++) {
                        const q = yy * w + xx;
                        // the speck: all touching pixels whose nearest colour is k – edge pixels too, so a thin
                        // line (many pixels in a row) is no speck; around it: the ordinary pixels of other colours
                        if (a[q] !== k) { if (kind[q] !== BLEND && !far[q]) around[a[q]]++; continue; }
                        if (kind[q] === CORE || size >= SPECK) { small = false; break; }
                        if (mark[q] !== p0) { mark[q] = p0; queue[size++] = q; }
                    }
                }
            }
            if (!small) continue;
            // a short stroke in exactly this colour (a rib, a dash, a letter) is not a speck: a speck's pixels are
            // partly covered, their tones scatter around the palette colour
            let exact = 0;
            for (let i = 0; i < size; i++) {
                const j = queue[i] * 4;
                const dr = lut[rgba[j]] - palette[k * 3], dg = lut[rgba[j + 1]] - palette[k * 3 + 1], db = lut[rgba[j + 2]] - palette[k * 3 + 2];
                if (dr * dr + dg * dg + db * db <= EXACT2) exact++;
            }
            if (exact >= Math.max(2, size / 4)) continue;
            let c1 = -1;
            for (let c = 0; c < count; c++) if (around[c] && (c1 < 0 || around[c] > around[c1])) c1 = c;
            if (c1 < 0 || via[k * count + c1] === 255) continue;
            for (let i = 0; i < size; i++) if (kind[queue[i]] !== BLEND) { far[queue[i]] = 1; own[queue[i]] = c1 + 1; }
        }
    }
    // mixes
    const seen = new Uint8Array(count);
    const cand: number[] = [];
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const p = y * w + x;
            const isBlend = kind[p] === BLEND;
            if (!isBlend && !far[p]) continue;
            const i = p * 4, r = lut[rgba[i]], g = lut[rgba[i + 1]], bl = lut[rgba[i + 2]];
            // colours of the ordinary pixels around
            cand.length = 0;
            for (let rad = 1; rad <= 3 && cand.length < 2; rad++) {
                for (const c of cand) seen[c] = 0;
                cand.length = 0;
                const y0 = Math.max(0, y - rad), y1 = Math.min(h - 1, y + rad), x0 = Math.max(0, x - rad), x1 = Math.min(w - 1, x + rad);
                for (let yy = y0; yy <= y1; yy++) {
                    for (let xx = x0; xx <= x1; xx++) {
                        const q = yy * w + xx;
                        if (kind[q] === BLEND || far[q]) continue;
                        const c = a[q];
                        if (!seen[c]) { seen[c] = 1; cand.push(c); }
                    }
                }
                if (far[p] && cand.length) break;   // its surroundings are the pixels right next to it
            }
            for (const c of cand) seen[c] = 0;
            if (!cand.length) continue;
            let ba = a[p], bb = ba, bt = 0, best = Infinity;
            const tryPair = (c1: number, c2: number) => {
                const r1 = palette[c1 * 3], g1 = palette[c1 * 3 + 1], b1 = palette[c1 * 3 + 2];
                const dr = palette[c2 * 3] - r1, dg = palette[c2 * 3 + 1] - g1, db = palette[c2 * 3 + 2] - b1;
                const len2 = dr * dr + dg * dg + db * db;
                let s = len2 ? ((r - r1) * dr + (g - g1) * dg + (bl - b1) * db) / len2 : 0;
                s = s < 0 ? 0 : s > 1 ? 1 : s;
                const res = (r - r1 - s * dr) ** 2 + (g - g1 - s * dg) ** 2 + (bl - b1 - s * db) ** 2;
                // of two mixes that explain the pixel about equally well, the one of the nearer colours counts: an
                // edge pixel of a dark brown line is paper + brown, not a little more paper + black
                // A thin line or gap (far pixel) can be any palette colour, not only one from next door: there the
                // more frequent colour counts (they are tried first; a later one must explain the pixel clearly
                // better) – a gap between two black walls is paper showing through, not a grey line.
                const score = far[p] ? res + CLEARLY : res + NEAR * len2;
                if (score < best) { best = far[p] ? res : score; ba = c1; bb = c2; bt = s; }
            };
            // an edge pixel with only one colour around it that it does not match: its other colour is not next
            // door – a piece of a thin line or gap between two such pieces; treated like those
            if (!far[p] && cand.length === 1) {
                const c0 = cand[0];
                if ((r - palette[c0 * 3]) ** 2 + (g - palette[c0 * 3 + 1]) ** 2 + (bl - palette[c0 * 3 + 2]) ** 2 > FAR2) far[p] = 1;
            }
            if (far[p]) {
                const self = own[p] ? a[p] : -1;
                // (a speck sits in the colour found around it; a thin line in one of the colours next to the pixel)
                for (const c1 of own[p] ? [own[p] - 1] : cand) for (let c2 = 0; c2 < count; c2++) if (c2 !== self) tryPair(c1, c2);
            } else if (cand.length === 1) {
                tryPair(cand[0], cand[0]);
            } else {
                for (let u = 0; u < cand.length; u++) for (let v = u + 1; v < cand.length; v++) tryPair(cand[u], cand[v]);
            }
            const tb = Math.round(bt * 255);
            if (tb === 0 || ba === bb) { a[p] = b[p] = ba; t[p] = 0; }
            else if (tb === 255) { a[p] = b[p] = bb; t[p] = 0; }
            else { a[p] = ba; b[p] = bb; t[p] = tb; }
        }
    }
    // Thin lines and thin gaps. The outline of a colour appears where its share crosses one half. Next to a full
    // pixel that puts an edge right – but a line thinner than a pixel never reaches one half (it would vanish, a
    // thin text stroke would break up), and a line of one pixel comes out too narrow. Such a pixel is a ridge: its
    // share of the line colour is larger than that of both neighbours across the line. The width of the line there
    // is the sum of the three shares; the ridge pixel gets (1 + width) / 2 and its two neighbours none – between
    // two empty neighbours that gives two outlines exactly `width` apart. Lines narrower than SEEN stay invisible
    // (noise) unless they continue a visible line; lines wider than a pixel are left as they are.
    const share = (q: number, c: number) => (a[q] === c ? 255 - t[q] : 0) + (t[q] && b[q] === c ? t[q] : 0);
    const raised = new Uint8Array(n), widthOf = new Uint8Array(n), lineOf = new Uint8Array(n);
    const side = new Int32Array(2 * n);
    const axes = [1, w, w + 1, w - 1];
    const perp = (o: number) => (o === 1 ? w : o === w ? 1 : o === w + 1 ? w - 1 : w + 1);
    for (let y = 2; y < h - 2; y++) {
        for (let x = 2; x < w - 2; x++) {
            const p = y * w + x;
            if (!t[p]) continue;
            // the line colour: the one with the smaller share (a far pixel: the one that is not around it)
            const line = far[p] || t[p] < 128 ? b[p] : a[p];
            const own2 = share(p, line);
            if (own2 >= 255) continue;
            let best = 256 * 3, o1 = 0;
            for (const o of axes) {
                const s1 = share(p - o, line), s2 = share(p + o, line);
                // a ridge across this axis (of two equal pixels the first one counts) – and beyond the neighbours
                // the colour is gone: along an ordinary edge the pixels further on have the colour too
                if (s1 < own2 && s2 <= own2 && s1 < 128 && s2 < 128 && s1 + s2 < best
                    && share(p - 2 * o, line) < GONE && share(p + 2 * o, line) < GONE
                    // … and it is not the soft rim of an area: no full pixel right beside it along the line
                    && share(p - perp(o), line) < FULL && share(p + perp(o), line) < FULL) { best = s1 + s2; o1 = o; }
            }
            if (!o1) continue;
            const width = own2 + best;
            if (width < FAINT * 255 || width > 255) continue;
            // 1 = clearly there, 2 = faint: only kept as the continuation of a line that is clearly there (below)
            raised[p] = width >= SEEN * 255 ? 1 : 2; widthOf[p] = width; lineOf[p] = line;
            side[2 * p] = p - o1; side[2 * p + 1] = p + o1;
        }
    }
    // A line whose width wavers around SEEN would come out as dashes. Faint pieces that touch a clear piece of the
    // same line (directly or through other faint pieces) belong to it; faint pieces on their own are noise.
    {
        const todo: number[] = [];
        for (let p = 0; p < n; p++) if (raised[p] === 1) todo.push(p);
        while (todo.length) {
            const p = todo.pop()!;
            for (const o of [-w - 1, -w, -w + 1, -1, 1, w - 1, w, w + 1]) {
                const q2 = p + o;
                if (raised[q2] === 2 && lineOf[q2] === lineOf[p]) { raised[q2] = 1; todo.push(q2); }
            }
        }
        for (let p = 0; p < n; p++) if (raised[p] === 2) raised[p] = 0;
    }
    const setShare = (p: number, line: number, v: number) => {
        const other = a[p] === line ? b[p] : a[p];
        if (v >= 255) { a[p] = b[p] = line; t[p] = 0; }
        else if (v <= 0) { a[p] = b[p] = other; t[p] = 0; }
        else { a[p] = other; b[p] = line; t[p] = v; }
    };
    for (let p = 0; p < n; p++) {
        if (!raised[p]) continue;
        const line = lineOf[p];
        for (const q of [side[2 * p], side[2 * p + 1]]) if (!raised[q] && t[q] && (a[q] === line || b[q] === line)) setShare(q, line, 0);
    }
    for (let p = 0; p < n; p++) if (raised[p]) setShare(p, lineOf[p], Math.round((255 + widthOf[p]) / 2));
    const area = new Float64Array(count);
    for (let p = 0; p < n; p++) { area[a[p]] += 255 - t[p]; area[b[p]] += t[p]; }
    for (let c = 0; c < count; c++) area[c] /= 255;
    return { width: w, height: h, palette, count, a, b, t, area };
}

/**
 * Borders between two similar colours (two greens of a leaf, in a compressed picture): the pixels along them are
 * not marked as edge pixels – the contrast is too low for that – so each simply has its nearer colour, and noise
 * decides pixel by pixel: the border comes out ragged. Here every pure pixel next to a pure pixel of another flat
 * colour gets the share of that colour it really has (its position between the two palette colours). The outline
 * then runs where the colour is half-way – a smooth line instead of a staircase of noise.
 * `flat`: number of flat colours (paints from there on are gradients and are left alone).
 */
export function softenBorders(rgba: Uint8ClampedArray | Uint8Array, lut: Uint8Array, q: Quantized, flat: number) {
    const { width: w, height: h, a, b, t, palette } = q;
    const n = w * h;
    const other = new Int32Array(n).fill(-1), share = new Uint8Array(n);
    for (let y = 1; y < h - 1; y++) {
        for (let x = 1; x < w - 1; x++) {
            const p = y * w + x;
            if (t[p]) continue;
            const i = a[p];
            if (i >= flat) continue;
            const r = lut[rgba[p * 4]] - palette[i * 3], g = lut[rgba[p * 4 + 1]] - palette[i * 3 + 1], bl = lut[rgba[p * 4 + 2]] - palette[i * 3 + 2];
            let best = SOFTEN;
            for (const o of [-1, 1, -w, w]) {
                const j = a[p + o];
                if (t[p + o] || j === i || j >= flat) continue;
                const dr = palette[j * 3] - palette[i * 3], dg = palette[j * 3 + 1] - palette[i * 3 + 1], db = palette[j * 3 + 2] - palette[i * 3 + 2];
                const sh = (r * dr + g * dg + bl * db) / (dr * dr + dg * dg + db * db);
                if (sh > best) { best = sh; other[p] = j; }
            }
            if (other[p] >= 0) share[p] = Math.round(Math.min(0.5, best) * 255);
        }
    }
    for (let p = 0; p < n; p++) if (other[p] >= 0) { b[p] = other[p]; t[p] = share[p]; }
}

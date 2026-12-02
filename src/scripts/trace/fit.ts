// Tracer, step 3 (docs/trace.md): from a dense outline (contour.ts, a point every pixel or so) to few clean segments –
// straight lines where the outline is straight, corners where it has corners, curves in between.
//
// 1. A circle is recognised as a whole (least-squares circle through all points).
// 2. The outline is reduced to the vertices of a polygon that stays within the tolerance (split at the farthest
//    point, recursively). On a straight stretch that leaves one long edge, on a curve many short ones.
// 3. Corner or curve? At a vertex the polygon turns by an angle; were it a smooth curve, the polygon would cut it
//    off by about edge × angle / 8 there. If that is more than the tolerance allows, the reduction would have put
//    more vertices – so the turn is a real corner. The same measure tells whether an edge is a straight line: an
//    edge too long for the turns at its ends (or between two corners).
// 4. Straight lines are fitted again through all their points (least squares – accurate to a fraction of a pixel),
//    nearly horizontal / vertical ones become exactly so, and two lines meet in their intersection: sharp corners.
// 5. The stretches in between are fitted with cubic Bézier curves (least squares with re-parameterisation, split
//    where the error is largest; after Schneider, "An algorithm for automatically fitting digitized curves"), tangent
//    to the neighbouring line where the joint is smooth.

export interface FitOptions {
    /** largest distance between the outline and the result, in pixels */
    tolerance: number;
    /** corners ↔ rounding: 1 = balanced, smaller = more corners, larger = rounder */
    rounding: number;
}

/**
 * A closed path: `xy` holds the start point, then per segment its points – 2 numbers for a line (end),
 * 6 for a curve (two control points, end); `curve[i]` tells which. The last segment ends at the start point.
 */
export interface SubPath {
    xy: number[];
    curve: boolean[];
}

const KAPPA = 0.5522847498;
/** a line that deviates less than this (sine of the angle) from horizontal / vertical is made exactly so */
const SNAP = 0.011;
/** a straight line may be bowed by at most this share of the tolerance */
const BOW = 0.3;
const SPLIT_SPAN = 3;
/** a curved piece with more outline points than this is halved before a curve is tried */
const LONG_PIECE = 400;
/** the outline has left a line when it is this share of the tolerance away from it */
const LEAVE = 0.2;
/** a rounded stretch between two lines is their corner when the lines meet within CORNER_GAP pixels of the outline
 *  (at balanced rounding) and the stretch is at most CORNER_RUN pixels long */
const CORNER_GAP = 1, CORNER_RUN = 7;
/** shortest edge that can be a straight line (pixels) */
const MIN_LINE = 2.5;
/** outlines up to this length (pixels) are tried as a small polygon first */
const SMALL = 60;

/** circle through the points (algebraic least squares) or null */
function fitCircle(p: Float32Array, n: number, tol: number): { cx: number; cy: number; r: number } | null {
    let mx = 0, my = 0;
    for (let i = 0; i < n; i++) { mx += p[2 * i]; my += p[2 * i + 1]; }
    mx /= n; my /= n;
    let suu = 0, suv = 0, svv = 0, suuu = 0, svvv = 0, suvv = 0, svuu = 0;
    for (let i = 0; i < n; i++) {
        const u = p[2 * i] - mx, v = p[2 * i + 1] - my;
        suu += u * u; suv += u * v; svv += v * v;
        suuu += u * u * u; svvv += v * v * v; suvv += u * v * v; svuu += v * u * u;
    }
    const det = suu * svv - suv * suv;
    if (Math.abs(det) < 1e-9) return null;
    const bu = (suuu + suvv) / 2, bv = (svvv + svuu) / 2;
    const uc = (bu * svv - bv * suv) / det, vc = (bv * suu - bu * suv) / det;
    const r = Math.sqrt(uc * uc + vc * vc + (suu + svv) / n);
    const cx = mx + uc, cy = my + vc;
    if (!(r > 2 * tol)) return null;
    for (let i = 0; i < n; i++) {
        if (Math.abs(Math.hypot(p[2 * i] - cx, p[2 * i + 1] - cy) - r) > tol) return null;
    }
    return { cx, cy, r };
}

function circlePath(cx: number, cy: number, r: number, clockwise: boolean): SubPath {
    const k = KAPPA * r, s = clockwise ? 1 : -1;
    // start at the right, then down (clockwise on screen) or up
    return {
        xy: [cx + r, cy,
            cx + r, cy + s * k, cx + k, cy + s * r, cx, cy + s * r,
            cx - k, cy + s * r, cx - r, cy + s * k, cx - r, cy,
            cx - r, cy - s * k, cx - k, cy - s * r, cx, cy - s * r,
            cx + k, cy - s * r, cx + r, cy - s * k, cx + r, cy],
        curve: [true, true, true, true],
    };
}

/** vertices of a polygon within `tol` of the closed outline (indices into the points, ascending) */
function reduce(p: Float32Array, n: number, tol: number): number[] {
    let far = 0, fd = -1;
    for (let i = 1; i < n; i++) {
        const d = (p[2 * i] - p[0]) ** 2 + (p[2 * i + 1] - p[1]) ** 2;
        if (d > fd) { fd = d; far = i; }
    }
    const keep = new Uint8Array(n + 1);
    keep[0] = keep[far] = keep[n] = 1;
    const stack = [0, far, far, n];
    while (stack.length) {
        const hi = stack.pop()!, lo = stack.pop()!;
        if (hi - lo < 2) continue;
        const ax = p[2 * lo], ay = p[2 * lo + 1], bx = p[2 * (hi % n)], by = p[2 * (hi % n) + 1];
        const dx = bx - ax, dy = by - ay, len = Math.hypot(dx, dy);
        let worst = -1, wd = tol;
        for (let i = lo + 1; i < hi; i++) {
            const ex = p[2 * i] - ax, ey = p[2 * i + 1] - ay;
            let d: number;
            if (len < 1e-6) d = Math.hypot(ex, ey);
            else {
                const s = (ex * dx + ey * dy) / (len * len);
                d = s < 0 ? Math.hypot(ex, ey) : s > 1 ? Math.hypot(p[2 * i] - bx, p[2 * i + 1] - by) : Math.abs(ex * dy - ey * dx) / len;
            }
            if (d > wd) { wd = d; worst = i; }
        }
        if (worst >= 0) { keep[worst] = 1; stack.push(lo, worst, worst, hi); }
    }
    const v: number[] = [];
    for (let i = 0; i < n; i++) if (keep[i]) v.push(i);
    // the two start vertices were arbitrary: drop them where the polygon stays within the tolerance without them
    for (const cand of [0, far]) {
        const k = v.indexOf(cand);
        if (k < 0 || v.length <= 3) continue;
        const lo = v[(k + v.length - 1) % v.length], hi = v[(k + 1) % v.length];
        const ax = p[2 * lo], ay = p[2 * lo + 1], dx = p[2 * hi] - ax, dy = p[2 * hi + 1] - ay, len = Math.hypot(dx, dy);
        if (len < 1e-6) continue;
        let ok = true;
        for (let i = (lo + 1) % n; i !== hi; i = (i + 1) % n) {
            const ex = p[2 * i] - ax, ey = p[2 * i + 1] - ay;
            const s = (ex * dx + ey * dy) / (len * len);
            if (s < 0 || s > 1 || Math.abs(ex * dy - ey * dx) / len > tol) { ok = false; break; }
        }
        if (ok) v.splice(k, 1);
    }
    return v;
}

interface Line { px: number; py: number; dx: number; dy: number }

/** least-squares line through the outline points lo…hi (cyclic), without the stretch right at the ends (rounded by the pixels) */
function fitLine(p: Float32Array, n: number, lo: number, hi: number): Line {
    const ax = p[2 * lo], ay = p[2 * lo + 1], bx = p[2 * hi], by = p[2 * hi + 1];
    const cx = bx - ax, cy = by - ay, len = Math.hypot(cx, cy);
    const chord: Line = { px: ax, py: ay, dx: cx / (len || 1), dy: cy / (len || 1) };
    if (len < 3) return chord;
    const trim = Math.min(1.25, len / 4);
    let m = 0, sx = 0, sy = 0, sxx = 0, sxy = 0, syy = 0;
    for (let i = lo; ; i = (i + 1) % n) {
        const x = p[2 * i], y = p[2 * i + 1];
        const s = (x - ax) * chord.dx + (y - ay) * chord.dy;
        if (s >= trim && s <= len - trim) { m++; sx += x; sy += y; sxx += x * x; sxy += x * y; syy += y * y; }
        if (i === hi) break;
    }
    if (m < 3) return chord;
    sx /= m; sy /= m;
    const a = sxx / m - sx * sx, b = sxy / m - sx * sy, c = syy / m - sy * sy;
    const ang = 0.5 * Math.atan2(2 * b, a - c);
    let dx = Math.cos(ang), dy = Math.sin(ang);
    if (dx * chord.dx + dy * chord.dy < 0) { dx = -dx; dy = -dy; }
    if (len >= 4) {
        if (Math.abs(dy) < SNAP) { dx = Math.sign(dx); dy = 0; }
        else if (Math.abs(dx) < SNAP) { dx = 0; dy = Math.sign(dy); }
    }
    return { px: sx, py: sy, dx, dy };
}

// --- Bézier fitting ---

type Pt = [number, number];

function bezierAt(b: Pt[], t: number): Pt {
    const u = 1 - t, c0 = u * u * u, c1 = 3 * u * u * t, c2 = 3 * u * t * t, c3 = t * t * t;
    return [c0 * b[0][0] + c1 * b[1][0] + c2 * b[2][0] + c3 * b[3][0], c0 * b[0][1] + c1 * b[1][1] + c2 * b[2][1] + c3 * b[3][1]];
}

/** control points for the points d[first…last] with the given parameters and end tangents (least squares for the two handle lengths) */
function generate(d: Pt[], first: number, last: number, u: number[], t1: Pt, t2: Pt): Pt[] {
    const p0 = d[first], p3 = d[last];
    let c00 = 0, c01 = 0, c11 = 0, x0 = 0, x1 = 0;
    for (let i = first; i <= last; i++) {
        const t = u[i - first], s = 1 - t;
        const b0 = s * s * s, b1 = 3 * s * s * t, b2 = 3 * s * t * t, b3 = t * t * t;
        const a1x = t1[0] * b1, a1y = t1[1] * b1, a2x = t2[0] * b2, a2y = t2[1] * b2;
        c00 += a1x * a1x + a1y * a1y; c01 += a1x * a2x + a1y * a2y; c11 += a2x * a2x + a2y * a2y;
        const tx = d[i][0] - (p0[0] * (b0 + b1) + p3[0] * (b2 + b3)), ty = d[i][1] - (p0[1] * (b0 + b1) + p3[1] * (b2 + b3));
        x0 += a1x * tx + a1y * ty; x1 += a2x * tx + a2y * ty;
    }
    const det = c00 * c11 - c01 * c01;
    const seg = Math.hypot(p3[0] - p0[0], p3[1] - p0[1]);
    let al = 0, ar = 0;
    if (Math.abs(det) > 1e-12) { al = (x0 * c11 - x1 * c01) / det; ar = (c00 * x1 - c01 * x0) / det; }
    // handles that point backwards or are tiny: fall back to a third of the distance
    const eps = 1e-6 * seg;
    if (al < eps || ar < eps || al > 4 * seg || ar > 4 * seg) al = ar = seg / 3;
    return [p0, [p0[0] + t1[0] * al, p0[1] + t1[1] * al], [p3[0] + t2[0] * ar, p3[1] + t2[1] * ar], p3];
}

function maxError(d: Pt[], first: number, last: number, b: Pt[], u: number[]): { err: number; at: number } {
    let err = 0, at = (first + last) >> 1;
    for (let i = first + 1; i < last; i++) {
        const q = bezierAt(b, u[i - first]);
        const e = (q[0] - d[i][0]) ** 2 + (q[1] - d[i][1]) ** 2;
        if (e > err) { err = e; at = i; }
    }
    return { err, at };
}

/** one Newton step per point towards the nearest parameter on the curve */
function reparam(d: Pt[], first: number, u: number[], b: Pt[]): number[] {
    const q1: Pt[] = [0, 1, 2].map(i => [3 * (b[i + 1][0] - b[i][0]), 3 * (b[i + 1][1] - b[i][1])] as Pt);
    const q2: Pt[] = [0, 1].map(i => [2 * (q1[i + 1][0] - q1[i][0]), 2 * (q1[i + 1][1] - q1[i][1])] as Pt);
    return u.map((t, k) => {
        const q = bezierAt(b, t), s = 1 - t;
        const d1x = s * s * q1[0][0] + 2 * s * t * q1[1][0] + t * t * q1[2][0], d1y = s * s * q1[0][1] + 2 * s * t * q1[1][1] + t * t * q1[2][1];
        const d2x = s * q2[0][0] + t * q2[1][0], d2y = s * q2[0][1] + t * q2[1][1];
        const ex = q[0] - d[first + k][0], ey = q[1] - d[first + k][1];
        const den = d1x * d1x + d1y * d1y + ex * d2x + ey * d2y;
        if (Math.abs(den) < 1e-12) return t;
        const nt = t - (ex * d1x + ey * d1y) / den;
        return nt < 0 ? 0 : nt > 1 ? 1 : nt;
    });
}

const unit = (x: number, y: number): Pt => { const l = Math.hypot(x, y) || 1; return [x / l, y / l]; };

/** direction of the outline at d[at], looking `dir` (+1 forwards, −1 backwards) over about `span` pixels */
function tangent(d: Pt[], at: number, dir: 1 | -1, lo: number, hi: number, span: number): Pt {
    let sx = 0, sy = 0, m = 0;
    for (let i = at + dir; i >= lo && i <= hi; i += dir) {
        const ex = d[i][0] - d[at][0], ey = d[i][1] - d[at][1];
        sx += ex; sy += ey; m++;
        if (ex * ex + ey * ey > span * span) break;
    }
    return m ? unit(sx, sy) : [dir, 0];
}

/** cubic curves through d[first…last] within `tol`, appended to out (6 numbers per curve) */
function fitCurve(d: Pt[], first0: number, last0: number, tStart: Pt, tEnd: Pt, tol: number, out: number[], curve: boolean[]) {
    const push = (b: Pt[]) => { out.push(b[1][0], b[1][1], b[2][0], b[2][1], b[3][0], b[3][1]); curve.push(true); };
    const tol2 = tol * tol;
    // pieces still to fit, the next one on top (no recursion: an outline can need thousands of pieces)
    const todo: [number, number, Pt, Pt][] = [[first0, last0, tStart, tEnd]];
    while (todo.length) {
        const [first, last, t1, t2] = todo.pop()!;
        if (last - first === 1) {
            const dist = Math.hypot(d[last][0] - d[first][0], d[last][1] - d[first][1]) / 3;
            push([d[first], [d[first][0] + t1[0] * dist, d[first][1] + t1[1] * dist], [d[last][0] + t2[0] * dist, d[last][1] + t2[1] * dist], d[last]]);
            continue;
        }
        let at = (first + last) >> 1;
        // a very long piece is halved without trying (keeps the work near n · log n)
        if (last - first <= LONG_PIECE) {
            // parameters by chord length
            let u: number[] = [0];
            for (let i = first + 1; i <= last; i++) u.push(u[i - first - 1] + Math.hypot(d[i][0] - d[i - 1][0], d[i][1] - d[i - 1][1]));
            const total = u[u.length - 1] || 1;
            u = u.map(v => v / total);
            let b = generate(d, first, last, u, t1, t2);
            let e = maxError(d, first, last, b, u);
            let fits = e.err < tol2;
            for (let it = 0; it < 4 && !fits && e.err < 16 * tol2; it++) {
                u = reparam(d, first, u, b);
                b = generate(d, first, last, u, t1, t2);
                e = maxError(d, first, last, b, u);
                fits = e.err < tol2;
            }
            if (fits || last - first === 2) { push(b); continue; }
            at = e.at;
        }
        // split where the error is largest (not right at an end); the tangent there is the chord between the points
        // about SPLIT_SPAN pixels before and after – steady against noise
        if (last - first > 5) at = Math.max(first + 2, Math.min(last - 2, at));
        let lo = at - 1, hi = at + 1;
        while (lo > first && Math.hypot(d[lo][0] - d[at][0], d[lo][1] - d[at][1]) < SPLIT_SPAN) lo--;
        while (hi < last && Math.hypot(d[hi][0] - d[at][0], d[hi][1] - d[at][1]) < SPLIT_SPAN) hi++;
        const c = unit(d[hi][0] - d[lo][0], d[hi][1] - d[lo][1]);
        todo.push([at, last, c, t2], [first, at, t1, [-c[0], -c[1]]]);
    }
}

// --- the outline as a whole ---

/**
 * The outline points lo…hi (cyclic) against their least-squares line: `dev` = largest distance, `bow` = how far the
 * middle third lies to one side of the two outer thirds. Noise scatters around the line (no bow); a piece of an arc
 * is bowed – that tells a straight line from a flat curve.
 */
function lineStats(p: Float32Array, n: number, lo: number, hi: number): { dev: number; bow: number } {
    let m = 0, sx = 0, sy = 0, sxx = 0, sxy = 0, syy = 0;
    for (let i = lo; ; i = (i + 1) % n) {
        const x = p[2 * i], y = p[2 * i + 1];
        m++; sx += x; sy += y; sxx += x * x; sxy += x * y; syy += y * y;
        if (i === hi) break;
    }
    sx /= m; sy /= m;
    const ang = 0.5 * Math.atan2(2 * (sxy / m - sx * sy), sxx / m - sx * sx - (syy / m - sy * sy));
    const dx = Math.cos(ang), dy = Math.sin(ang);
    const s0 = (p[2 * lo] - sx) * dx + (p[2 * lo + 1] - sy) * dy, s1 = (p[2 * hi] - sx) * dx + (p[2 * hi + 1] - sy) * dy;
    let dev = 0, mid = 0, nMid = 0, ends = 0, nEnds = 0;
    for (let i = lo; ; i = (i + 1) % n) {
        const ex = p[2 * i] - sx, ey = p[2 * i + 1] - sy;
        const d = ey * dx - ex * dy, u = s1 !== s0 ? (ex * dx + ey * dy - s0) / (s1 - s0) : 0.5;
        if (Math.abs(d) > dev) dev = Math.abs(d);
        if (u > 1 / 3 && u < 2 / 3) { mid += d; nMid++; } else { ends += d; nEnds++; }
        if (i === hi) break;
    }
    return { dev, bow: nMid > 1 && nEnds > 3 ? Math.abs(mid / nMid - ends / nEnds) : 0 };
}

/**
 * Noise can leave a vertex in the middle of a straight stretch (two edges with a tiny turn between them). Vertices
 * with a small turn are dropped where one line through all points of the neighbouring edges still fits (and the
 * points are not bowed – on an arc the vertices stay).
 */
function mergeStraight(p: Float32Array, n: number, v: number[], tol: number): number[] {
    const m = v.length;
    if (m < 4) return v;
    const small: boolean[] = [];
    for (let k = 0; k < m; k++) {
        const a = v[(k + m - 1) % m], b = v[k], c = v[(k + 1) % m];
        const ux = p[2 * b] - p[2 * a], uy = p[2 * b + 1] - p[2 * a + 1], wx = p[2 * c] - p[2 * b], wy = p[2 * c + 1] - p[2 * b + 1];
        small.push(Math.abs(Math.atan2(ux * wy - uy * wx, ux * wx + uy * wy)) < 0.3);
    }
    let s = small.indexOf(false);
    if (s < 0) s = 0;
    const out: number[] = [];
    for (let i = 0; i < m;) {
        out.push(v[(s + i) % m]);
        let next = i + 1;
        // extend the edge over following vertices with a small turn while one line fits
        while (next < m && small[(s + next) % m]) {
            const st = lineStats(p, n, v[(s + i) % m], v[(s + next + 1) % m]);
            if (st.dev > 1.25 * tol || st.bow > BOW * tol) break;
            next++;
        }
        i = next;
    }
    return out.length >= 3 ? out : v;
}

/**
 * A small shape with a few clear corners – the dash of a dashed line, a small square, a triangle: at that size the
 * pixels round every corner so much that corner and curve cannot be told apart by the turn alone. If a polygon of
 * at most six straight edges (through the points of each edge, meeting in their intersections) follows the whole
 * outline closely, the shape is that polygon. Round shapes fail: a circle is found before, an oval needs more
 * vertices or flatter turns.
 */
function smallPolygon(p: Float32Array, n: number, tol: number): SubPath | null {
    const v = reduce(p, n, Math.min(0.9, 1.8 * tol));
    const m = v.length;
    if (m < 3 || m > 6) return null;
    const lines: Line[] = [];
    for (let k = 0; k < m; k++) {
        const a = v[(k + m - 1) % m], b = v[k], c = v[(k + 1) % m];
        const ux = p[2 * b] - p[2 * a], uy = p[2 * b + 1] - p[2 * a + 1], wx = p[2 * c] - p[2 * b], wy = p[2 * c + 1] - p[2 * b + 1];
        if (Math.hypot(wx, wy) < 0.8 || Math.abs(Math.atan2(ux * wy - uy * wx, ux * wx + uy * wy)) < 1.2) return null;
        const l = fitLine(p, n, b, c);
        // short edges: their direction is uncertain by a few degrees – nearly axis-parallel means axis-parallel
        if (Math.abs(l.dy) < 6 * SNAP) { l.dx = Math.sign(l.dx); l.dy = 0; } else if (Math.abs(l.dx) < 6 * SNAP) { l.dx = 0; l.dy = Math.sign(l.dy); }
        lines.push(l);
    }
    const xy: number[] = [];
    for (let k = 0; k < m; k++) {
        const la = lines[(k + m - 1) % m], lb = lines[k];
        const cross = la.dx * lb.dy - la.dy * lb.dx;
        if (Math.abs(cross) < 0.05) return null;
        const t = ((lb.px - la.px) * lb.dy - (lb.py - la.py) * lb.dx) / cross;
        const x = la.px + t * la.dx, y = la.py + t * la.dy;
        if (Math.hypot(x - p[2 * v[k]], y - p[2 * v[k] + 1]) > 1.5) return null;
        xy.push(x, y);
    }
    // every outline point close to the polygon
    for (let i = 0; i < n; i++) {
        let best = Infinity;
        for (let k = 0; k < m; k++) {
            const ax = xy[2 * k], ay = xy[2 * k + 1], j = (k + 1) % m, dx = xy[2 * j] - ax, dy = xy[2 * j + 1] - ay;
            const u = Math.max(0, Math.min(1, ((p[2 * i] - ax) * dx + (p[2 * i + 1] - ay) * dy) / (dx * dx + dy * dy || 1)));
            best = Math.min(best, Math.hypot(ax + u * dx - p[2 * i], ay + u * dy - p[2 * i + 1]));
        }
        if (best > Math.max(0.6, 1.2 * tol)) return null;
    }
    // start point, then one line per edge back to it
    return { xy: [...xy, xy[0], xy[1]], curve: new Array(m).fill(false) };
}

/**
 * A small elongated shape – a dash only a pixel or two wide: its ends are so short that no straight edge can be
 * found there. If the whole outline lies close to the rectangle around it (along its main direction), the shape is
 * that rectangle. An oval or a wedge is too far from the rectangle's corners.
 */
function smallBar(p: Float32Array, n: number, tol: number, clockwise: boolean): SubPath | null {
    let mx = 0, my = 0, sxx = 0, sxy = 0, syy = 0;
    for (let i = 0; i < n; i++) { mx += p[2 * i]; my += p[2 * i + 1]; }
    mx /= n; my /= n;
    for (let i = 0; i < n; i++) { const x = p[2 * i] - mx, y = p[2 * i + 1] - my; sxx += x * x; sxy += x * y; syy += y * y; }
    const ang = 0.5 * Math.atan2(2 * sxy, sxx - syy);
    let ux = Math.cos(ang), uy = Math.sin(ang);
    if (Math.abs(uy) < 0.1) { ux = 1; uy = 0; } else if (Math.abs(ux) < 0.1) { ux = 0; uy = 1; }
    let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
    for (let i = 0; i < n; i++) {
        const x = p[2 * i] - mx, y = p[2 * i + 1] - my, u = x * ux + y * uy, v = y * ux - x * uy;
        if (u < u0) u0 = u; if (u > u1) u1 = u; if (v < v0) v0 = v; if (v > v1) v1 = v;
    }
    // clearly elongated, and every point near one of the four sides
    if (u1 - u0 < 2 * (v1 - v0)) return null;
    const near = Math.max(0.6, 1.2 * tol);
    for (let i = 0; i < n; i++) {
        const x = p[2 * i] - mx, y = p[2 * i + 1] - my, u = x * ux + y * uy, v = y * ux - x * uy;
        if (Math.min(u - u0, u1 - u, v - v0, v1 - v) > near) return null;
    }
    const at = (u: number, v: number) => [mx + u * ux - v * uy, my + u * uy + v * ux];
    const c = [at(u0, v0), at(u1, v0), at(u1, v1), at(u0, v1)];
    if (!clockwise) c.reverse();
    return { xy: [...c.flat(), c[0][0], c[0][1]], curve: [false, false, false, false] };
}

/**
 * Fits one closed outline (x0,y0,x1,y1,…). Returns null when nothing is left of it (smaller than the tolerance).
 */
export function fitContour(p: Float32Array, opt: FitOptions): SubPath | null {
    const n = p.length >> 1;
    if (n < 3) return null;
    let area = 0, around = 0;
    for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        area += p[2 * i] * p[2 * j + 1] - p[2 * j] * p[2 * i + 1];
        around += Math.hypot(p[2 * j] - p[2 * i], p[2 * j + 1] - p[2 * i + 1]);
    }
    // a hairline is thinner than the tolerance: its two sides must not fall onto each other
    const tol = Math.min(opt.tolerance, 0.4 * Math.abs(area) / around);
    const circle = fitCircle(p, n, Math.min(tol, Math.max(0.3, opt.tolerance * 0.8)));
    if (circle) return circlePath(circle.cx, circle.cy, circle.r, area > 0);

    const small = around <= SMALL && opt.rounding <= 2 ? smallPolygon(p, n, tol) ?? smallBar(p, n, tol, area > 0) : null;
    if (small) return small;

    const v = mergeStraight(p, n, reduce(p, n, tol), tol);
    const m = v.length;
    if (m < 3) return null;
    const X = (i: number) => p[2 * v[i]], Y = (i: number) => p[2 * v[i] + 1];
    // edge k: vertex k → k+1; turn at vertex k: between edge k−1 and edge k
    const len = new Float64Array(m), turn = new Float64Array(m);
    for (let k = 0; k < m; k++) len[k] = Math.hypot(X((k + 1) % m) - X(k), Y((k + 1) % m) - Y(k));
    for (let k = 0; k < m; k++) {
        const a = (k + m - 1) % m, c = (k + 1) % m;
        const ux = X(k) - X(a), uy = Y(k) - Y(a), wx = X(c) - X(k), wy = Y(c) - Y(k);
        turn[k] = Math.abs(Math.atan2(ux * wy - uy * wx, ux * wx + uy * wy));
    }
    // corners and straight edges (see the top of the file)
    const limit = 1.5 * opt.rounding * tol;
    const sharp = opt.rounding >= 8 ? Infinity : Math.min(Math.PI, (75 * Math.PI / 180) * Math.max(0.25, opt.rounding));
    const corner0: boolean[] = [], straight0: boolean[] = [];
    for (let k = 0; k < m; k++) corner0.push(turn[k] > sharp || Math.min(len[(k + m - 1) % m], len[k]) * turn[k] / 8 > limit);
    for (let k = 0; k < m; k++) {
        const e = (k + 1) % m;
        // (a very short edge is no line of its own: it is part of a corner or of a curve)
        straight0.push(len[k] >= MIN_LINE && (corner0[k] || len[k] * turn[k] / 8 > limit) && (corner0[e] || len[k] * turn[e] / 8 > limit)
            && (len[k] < 4 || lineStats(p, n, v[k], v[e]).bow <= BOW * tol));
    }
    const lines0: (Line | null)[] = straight0.map((s, k) => (s ? fitLine(p, n, v[k], v[(k + 1) % m]) : null));
    const meet = (la: Line, lb: Line): Pt | null => {
        const cross = la.dx * lb.dy - la.dy * lb.dx;
        if (Math.abs(cross) < 0.05) return null;
        const s = ((lb.px - la.px) * lb.dy - (lb.py - la.py) * lb.dx) / cross;
        return [la.px + s * la.dx, la.py + s * la.dy];
    };

    // start at a vertex where a curve cannot continue across: after a line or at a corner
    let k0 = -1;
    for (let k = 0; k < m; k++) if (straight0[(k + m - 1) % m]) { k0 = k; break; }
    if (k0 < 0) for (let k = 0; k < m; k++) if (corner0[k]) { k0 = k; break; }
    const closedCurve = k0 < 0;
    if (closedCurve) k0 = 0;

    // The pixels round every corner off: a short curved stretch between two straight lines is their corner when the
    // lines meet close to the outline (a real rounding of radius r stays 0.4 r away from that point).
    // The polygon after that: vertex q (outline point `at`, corner or not, maybe a fixed position), edge q from
    // vertex q to q+1 (a line or curved).
    const close = CORNER_GAP / Math.max(0.25, opt.rounding);
    const at: number[] = [], corner: boolean[] = [], fixed: (Pt | null)[] = [], lines: (Line | null)[] = [];
    for (let step = 0; step < m;) {
        const k = (k0 + step) % m;
        const before = lines0[(k + m - 1) % m];
        if (before && !straight0[k] && opt.rounding < 8) {
            let run = 1, total = len[k];
            while (step + run < m && !straight0[(k + run) % m]) { total += len[(k + run) % m]; run++; }
            const after = step + run < m || !closedCurve ? lines0[(k + run) % m] : null;
            if (after && total <= CORNER_RUN) {
                const iEnd = v[(k + run) % m];
                /** distance from a point to the outline along the stretch */
                const gapTo = (x: Pt) => {
                    let gap = Infinity;
                    for (let i = v[k]; i !== iEnd; i = (i + 1) % n) {
                        const j = (i + 1) % n, ax = p[2 * i], ay = p[2 * i + 1], dx = p[2 * j] - ax, dy = p[2 * j + 1] - ay;
                        const u = Math.max(0, Math.min(1, ((x[0] - ax) * dx + (x[1] - ay) * dy) / (dx * dx + dy * dy || 1)));
                        gap = Math.min(gap, Math.hypot(ax + u * dx - x[0], ay + u * dy - x[1]));
                    }
                    return gap;
                };
                const x = meet(before, after);
                if (x && gapTo(x) <= close) {
                    at.push(v[(k + (run >> 1)) % m]); corner.push(true); fixed.push(x); lines.push(after);
                    step += run + 1;
                    continue;
                }
                // The blunt end of a bar or slot: two corners with a short straight piece between them. That piece
                // is the line through the middle of the stretch.
                let along = 0;
                const mid: number[] = [];
                for (let i = v[k]; i !== iEnd; i = (i + 1) % n) {
                    const j = (i + 1) % n;
                    along += Math.hypot(p[2 * j] - p[2 * i], p[2 * j + 1] - p[2 * i + 1]);
                    if (along > 0.3 * total && along < 0.7 * total) mid.push(j);
                }
                if (mid.length >= 2) {
                    const a0 = mid[0], a1 = mid[mid.length - 1];
                    const dx = p[2 * a1] - p[2 * a0], dy = p[2 * a1 + 1] - p[2 * a0 + 1], l = Math.hypot(dx, dy);
                    if (l > 0.5) {
                        const stub: Line = { px: (p[2 * a0] + p[2 * a1]) / 2, py: (p[2 * a0 + 1] + p[2 * a1 + 1]) / 2, dx: dx / l, dy: dy / l };
                        if (Math.abs(stub.dy) < 4 * SNAP) { stub.dx = Math.sign(stub.dx); stub.dy = 0; }
                        else if (Math.abs(stub.dx) < 4 * SNAP) { stub.dx = 0; stub.dy = Math.sign(stub.dy); }
                        const x1 = meet(before, stub), x2 = meet(stub, after);
                        if (x1 && x2 && gapTo(x1) <= close && gapTo(x2) <= close
                            && (x2[0] - x1[0]) * stub.dx + (x2[1] - x1[1]) * stub.dy > 0) {
                            at.push(v[k]); corner.push(true); fixed.push(x1); lines.push(stub);
                            at.push(iEnd); corner.push(true); fixed.push(x2); lines.push(after);
                            step += run + 1;
                            continue;
                        }
                    }
                }
            }
        }
        at.push(v[k]); corner.push(corner0[k]); fixed.push(null); lines.push(lines0[k]);
        step++;
    }
    const c = at.length;
    if (c < 2) return null;
    // A curve that runs smoothly into a line: the polygon's vertex sits where the curve is already the tolerance
    // away from the line – there its direction still differs from the line's. The joint moves along the line to
    // where the outline really leaves it (at most over 40 % of the line).
    for (let q = 0; q < c; q++) {
        const la = lines[(q + c - 1) % c], lb = lines[q];
        if (fixed[q] || corner[q] || !la === !lb) continue;
        const l = (la ?? lb)!, dir = lb ? 1 : -1;
        const other = at[(q + dir + c) % c];
        const span = Math.floor(0.4 * (((dir > 0 ? other - at[q] : at[q] - other) + n) % n));
        let i = at[q];
        for (let k = 0; k < span; k++) {
            if (Math.abs((p[2 * i] - l.px) * l.dy - (p[2 * i + 1] - l.py) * l.dx) <= LEAVE * tol) break;
            i = (i + dir + n) % n;
        }
        at[q] = i;
    }
    // node at every vertex: where two lines meet, on the line next to a curve, or the outline point itself
    const node: Pt[] = [];
    for (let q = 0; q < c; q++) {
        if (fixed[q]) { node.push(fixed[q]!); continue; }
        const la = lines[(q + c - 1) % c], lb = lines[q];
        const x = p[2 * at[q]], y = p[2 * at[q] + 1];
        if (la && lb) {
            const i = meet(la, lb);
            node.push(i && Math.hypot(i[0] - x, i[1] - y) < Math.max(2, 4 * tol) ? i : [x, y]);
        } else if (la || lb) {
            const l = (la ?? lb)!;
            const s = (x - l.px) * l.dx + (y - l.py) * l.dy;
            node.push([l.px + s * l.dx, l.py + s * l.dy]);
        } else node.push([x, y]);
    }

    const xy: number[] = [node[0][0], node[0][1]], curve: boolean[] = [];
    for (let step = 0; step < c;) {
        const q = step;
        if (lines[q]) {
            const e = node[(q + 1) % c];
            xy.push(e[0], e[1]); curve.push(false);
            step++;
            continue;
        }
        // a run of curved edges up to the next line, corner or the start
        let run = 1;
        while (step + run < c && !lines[q + run] && !corner[q + run]) run++;
        const qEnd = (q + run) % c;
        const d: Pt[] = [];
        for (let i = at[q]; ; i = (i + 1) % n) {
            d.push([p[2 * i], p[2 * i + 1]]);
            if (i === at[qEnd] && d.length > 1) break;
        }
        const last = d.length - 1;
        let t1: Pt, t2: Pt;
        if (closedCurve) {
            // one smooth loop: the same tangent at its start and end
            const a = tangent(d, 0, 1, 0, last, 2.5), b2 = tangent(d, last, -1, 0, last, 2.5);
            t1 = unit(a[0] - b2[0], a[1] - b2[1]);
            t2 = [-t1[0], -t1[1]];
        } else {
            const before = lines[(q + c - 1) % c], after = lines[qEnd];
            t1 = before && !corner[q] ? [before.dx, before.dy] : tangent(d, 0, 1, 0, last, 2.5);
            t2 = after && !corner[qEnd] ? [-after.dx, -after.dy] : tangent(d, last, -1, 0, last, 2.5);
        }
        d[0] = node[q];
        d[last] = node[qEnd];
        fitCurve(d, 0, last, t1, t2, tol, xy, curve);
        step += run;
    }
    return { xy, curve };
}

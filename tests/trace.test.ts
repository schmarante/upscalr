// Tracer without a browser (npm test): small drawings rendered here with soft edges (4×4 samples per pixel, like a
// rendered or scanned drawing) must come back as the shapes they were made of – colours, straight lines with sharp
// corners at the right place (finer than a pixel), circles, thin gaps – and the three file formats must be well-formed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { prepare, shape, type Drawing } from '../src/scripts/trace/trace.ts';
import { toEps, toPdf, toSvg } from '../src/scripts/trace/output.ts';

type Rgb = [number, number, number];
const WHITE: Rgb = [255, 255, 255], BLACK: Rgb = [0, 0, 0], BLUE: Rgb = [0, 0, 255];

/** a white page with shapes painted in order; `hit(x, y)` says whether a point belongs to the shape */
function render(w: number, h: number, shapes: { color: Rgb; hit: (x: number, y: number) => boolean }[]) {
    const rgba = new Uint8ClampedArray(w * h * 4);
    const N = 4;
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const sum = [0, 0, 0];
            for (let sy = 0; sy < N; sy++) {
                for (let sx = 0; sx < N; sx++) {
                    const px = x + (sx + 0.5) / N, py = y + (sy + 0.5) / N;
                    let c = WHITE;
                    for (const s of shapes) if (s.hit(px, py)) c = s.color;
                    sum[0] += c[0]; sum[1] += c[1]; sum[2] += c[2];
                }
            }
            rgba.set([sum[0] / (N * N), sum[1] / (N * N), sum[2] / (N * N), 255], (y * w + x) * 4);
        }
    }
    return rgba;
}

const rect = (x0: number, y0: number, x1: number, y1: number) => (x: number, y: number) => x >= x0 && x < x1 && y >= y0 && y < y1;
const SHAPE = { tolerance: 0.5, minArea: 1.9, rounding: 1 };
const trace = (rgba: Uint8ClampedArray, w: number, h: number, colors = 8): Drawing => shape(prepare(rgba, w, h, { colors, contrast: 1, gradients: true })!, SHAPE);

/** end points of the segments of a path */
function nodes(p: { xy: number[]; curve: boolean[] }) {
    const out: [number, number][] = [];
    let i = 2;
    for (const c of p.curve) { i += c ? 6 : 2; out.push([p.xy[i - 2], p.xy[i - 1]]); }
    return out;
}

test('a rectangle between the pixels: four straight lines, corners finer than a pixel', () => {
    const d = trace(render(64, 56, [{ color: BLACK, hit: rect(10.25, 12.5, 50.75, 40.25) }]), 64, 56);
    assert.deepEqual(d.background, WHITE);
    assert.equal(d.layers.length, 1);
    assert.deepEqual(d.layers[0].color, BLACK);
    assert.equal(d.shapes, 1);
    const p = d.layers[0].shapes[0].paths[0];
    assert.deepEqual(p.curve, [false, false, false, false]);
    const want = [[10.25, 12.5], [50.75, 12.5], [50.75, 40.25], [10.25, 40.25]];
    for (const [x, y] of nodes(p)) {
        assert.ok(want.some(([wx, wy]) => Math.abs(wx - x) < 0.08 && Math.abs(wy - y) < 0.08), `corner ${x}, ${y}`);
    }
    // exactly horizontal / vertical
    const n = nodes(p);
    for (let i = 0; i < 4; i++) {
        const a = n[i], b = n[(i + 1) % 4];
        assert.ok(a[0] === b[0] || a[1] === b[1], 'axis-parallel edge');
    }
});

test('a rotated square keeps sharp corners', () => {
    const c = Math.cos(0.5), s = Math.sin(0.5);
    const hit = (x: number, y: number) => { const u = (x - 40) * c + (y - 40) * s, v = -(x - 40) * s + (y - 40) * c; return Math.abs(u) < 20 && Math.abs(v) < 20; };
    const d = trace(render(80, 80, [{ color: BLUE, hit }]), 80, 80);
    const p = d.layers[0].shapes[0].paths[0];
    assert.deepEqual(p.curve, [false, false, false, false]);
    for (const [x, y] of nodes(p)) {
        const u = (x - 40) * c + (y - 40) * s, v = -(x - 40) * s + (y - 40) * c;
        assert.ok(Math.abs(Math.abs(u) - 20) < 0.15 && Math.abs(Math.abs(v) - 20) < 0.15, `corner ${u}, ${v}`);
    }
});

test('a ring: two circles (outline and hole), radius finer than a pixel', () => {
    const hit = (x: number, y: number) => { const r = Math.hypot(x - 40.3, y - 39.6); return r < 30 && r > 26; };
    const d = trace(render(80, 80, [{ color: BLACK, hit }]), 80, 80);
    assert.equal(d.shapes, 1);
    const paths = d.layers[0].shapes[0].paths;
    assert.equal(paths.length, 2);
    for (const [p, r] of [[paths[0], 30], [paths[1], 26]] as const) {
        assert.deepEqual(p.curve, [true, true, true, true]);
        for (const [x, y] of nodes(p)) assert.ok(Math.abs(Math.hypot(x - 40.3, y - 39.6) - r) < 0.12);
    }
});

test('soft edges add no colours; a few red pixels get their own', () => {
    const rgba = render(120, 60, [
        { color: BLUE, hit: rect(5.5, 5.5, 110.5, 9.5) }, { color: BLUE, hit: (x, y) => Math.abs(y - 20 - 0.3 * x) < 2 },
        { color: [255, 0, 0], hit: rect(100.3, 40.3, 104.6, 44.6) },
    ]);
    const d = trace(rgba, 120, 60, 16);
    assert.deepEqual(d.layers.map(l => l.color.join()).sort(), ['0,0,255', '255,0,0']);
});

test('two bars with a gap narrower than a pixel stay two shapes', () => {
    // gap of 0.5 px, on a pixel row and across two rows
    for (const y of [20, 20.5]) {
        const d = trace(render(60, 40, [{ color: BLACK, hit: rect(5, 10, 55, y) }, { color: BLACK, hit: rect(5, y + 0.5, 55, 30) }]), 60, 40);
        assert.equal(d.shapes, 2, `gap at ${y}`);
    }
});

test('a hairline thinner than a pixel is kept', () => {
    const d = trace(render(60, 40, [{ color: BLACK, hit: rect(5, 20.2, 55, 20.8) }]), 60, 40);
    assert.equal(d.shapes, 1);
});

test('touching colours overlap: no gap for the page to show through', () => {
    // grey box with a black frame: the grey continues underneath the frame
    const grey: Rgb = [200, 200, 200];
    const d = trace(render(60, 60, [{ color: BLACK, hit: rect(10.5, 10.5, 50.5, 50.5) }, { color: grey, hit: rect(14.5, 14.5, 46.5, 46.5) }]), 60, 60);
    const g = d.layers.find(l => l.color[0] === 200)!;
    const xs = nodes(g.shapes[0].paths[0]).map(n => n[0]);
    assert.ok(Math.min(...xs) < 14 && Math.min(...xs) > 11.5, `grey starts at ${Math.min(...xs)}`);
});

test('a gradient: colour bands without an edge between them become one shape with a linear gradient', async () => {
    // a bar that runs from dark blue to light blue, with a little noise (as after JPEG compression)
    const w = 240, h = 140, rgba = new Uint8ClampedArray(w * h * 4).fill(255);
    let seed = 7;
    const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff - 0.5; };
    for (let y = 20; y < 120; y++) for (let x = 30; x < 210; x++) {
        const f = (x - 30) / 180;
        [40 + 130 * f, 80 + 130 * f, 160 + 90 * f].forEach((c, k) => { rgba[(y * w + x) * 4 + k] = c + 6 * rnd(); });
    }
    const o = prepare(rgba.slice(), w, h, { colors: 16, contrast: 1, gradients: true })!;
    assert.ok(o.colors > 3, 'the palette alone needs several blues');
    const d = shape(o, SHAPE);
    const g = d.layers.filter(l => l.gradient);
    assert.equal(g.length, 1);
    assert.equal(d.gradients, 1);
    // the big shape is the bar: four straight sides
    const bar = g[0].shapes[0].paths[0];
    assert.deepEqual(bar.curve, [false, false, false, false]);
    // horizontal axis, dark blue on the left, light blue on the right
    const gr = g[0].gradient!;
    assert.ok(Math.abs(gr.y2 - gr.y1) < 1 && gr.x1 < 50 && gr.x2 > 190, `axis ${gr.x1},${gr.y1} → ${gr.x2},${gr.y2}`);
    const first = gr.stops[0].color, last = gr.stops[gr.stops.length - 1].color;
    assert.ok(Math.abs(first[0] - 44) < 8 && Math.abs(last[0] - 166) < 8, `stops ${first} … ${last}`);
    // without the option the bar stays in bands
    const bands = shape(prepare(rgba.slice(), w, h, { colors: 16, contrast: 1, gradients: false })!, SHAPE);
    assert.equal(bands.gradients, 0);
    assert.ok(bands.layers.length > 3);
    // all three formats carry the gradient
    assert.match(toSvg(d, { background: true }), /<linearGradient id="g0" gradientUnits="userSpaceOnUse"[^>]*><stop offset="0" stop-color="#[0-9a-f]{6}"\/>/);
    assert.match(toSvg(d, { background: true }), /<g fill="url\(#g0\)">/);
    const eps = toEps(d, { background: true });
    assert.match(eps, /%%LanguageLevel: 3\n/);
    assert.match(eps, /gsave clip newpath << \/ShadingType 2 .*>> shfill grestore newpath/);
    const pdf = new TextDecoder('latin1').decode(await toPdf(d, { background: true }));
    assert.match(pdf, /\/Resources << \/Pattern << \/P0 6 0 R >> >>/);
    assert.match(pdf, /6 0 obj\n<< \/Type \/Pattern \/PatternType 2 \/Matrix \[0\.75 0 0 -0\.75 0 105\] \/Shading << \/ShadingType 2 /);
    const xref = Number(pdf.match(/startxref\n(\d+)\n%%EOF\n$/)![1]);
    const offsets = [...pdf.slice(xref).matchAll(/(\d{10}) 00000 n /g)].map(m => Number(m[1]));
    assert.equal(offsets.length, 6);
    offsets.forEach((off, i) => assert.equal(pdf.slice(off, off + 7), `${i + 1} 0 obj`));
});

test('a line drawing has no gradients (and is left untouched by looking for them)', () => {
    const rgba = render(64, 56, [{ color: BLACK, hit: rect(10.25, 12.5, 50.75, 40.25) }]);
    const on = prepare(rgba.slice(), 64, 56, { colors: 8, contrast: 1, gradients: true })!;
    const off = prepare(rgba.slice(), 64, 56, { colors: 8, contrast: 1, gradients: false })!;
    assert.equal(on.gradients.length, 0);
    assert.deepEqual(on.contours.map(c => [...c.pts]), off.contours.map(c => [...c.pts]));
});

test('files: SVG, EPS and PDF are well-formed', async () => {
    const d = trace(render(64, 56, [{ color: BLACK, hit: rect(10.25, 12.5, 50.75, 40.25) }]), 64, 56);
    const svg = toSvg(d, { background: true });
    assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="64" height="56" viewBox="0 0 64 56">/);
    assert.match(svg, /<rect width="64" height="56" fill="#ffffff"\/>/);
    assert.match(svg, /<g fill="#000000">\n<path d="M[\d. ]+[HV][\d.]+[HV][\d.]+[HV][\d.]+[HV][\d.]+Z"\/>/);
    assert.doesNotMatch(toSvg(d, { background: false }), /<rect/);
    const eps = toEps(d, { background: true });
    assert.match(eps, /^%!PS-Adobe-3\.0 EPSF-3\.0\n/);
    assert.match(eps, /%%BoundingBox: 0 0 48 42\n/);
    assert.match(eps, /%%EOF\n$/);
    const pdf = new TextDecoder('latin1').decode(await toPdf(d, { background: true }));
    assert.match(pdf, /^%PDF-1\.4\n/);
    assert.match(pdf, /\/MediaBox \[0 0 48 42\]/);
    // the cross-reference table points at the objects
    const xref = Number(pdf.match(/startxref\n(\d+)\n%%EOF\n$/)![1]);
    assert.equal(pdf.slice(xref, xref + 4), 'xref');
    const offsets = [...pdf.slice(xref).matchAll(/(\d{10}) 00000 n /g)].map(m => Number(m[1]));
    offsets.forEach((o, i) => assert.equal(pdf.slice(o, o + 7), `${i + 1} 0 obj`));
    const len = Number(pdf.match(/\/Length (\d+)/)![1]), at = pdf.indexOf('stream\n') + 7;
    assert.equal(pdf.slice(at + len, at + len + 10), '\nendstream');
});

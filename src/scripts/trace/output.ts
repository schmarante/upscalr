// Tracer: writing the drawing as SVG, PDF or EPS (docs/trace.md "Ausgabe"). Own writers – all three formats only
// need filled paths of lines and cubic curves, flat or with a linear gradient (SVG linearGradient, PDF shading
// pattern, PostScript level 3 shfill). One pixel of the picture is one CSS pixel (1/96 inch) in SVG and
// 0.75 pt in PDF/EPS – the three files have the same size on paper.
//
// Pure functions – no DOM, testable in Node.

import type { Drawing, Rgb } from './trace.ts';
import type { SubPath } from './fit.ts';
import type { Gradient } from './gradient.ts';

export type VectorFormat = 'svg' | 'pdf' | 'eps';
export const VECTOR_FORMATS: Record<VectorFormat, { mime: string; ext: string }> = {
    svg: { mime: 'image/svg+xml', ext: 'svg' },
    pdf: { mime: 'application/pdf', ext: 'pdf' },
    eps: { mime: 'application/postscript', ext: 'eps' },
};

export interface OutputOptions {
    /** the page colour as a rectangle below everything (off = transparent page) */
    background: boolean;
}

const PT = 0.75;
/** a number with at most two decimals, without trailing zeros */
const num = (v: number) => { const s = (Math.round(v * 100) / 100).toString(); return s === '-0' ? '0' : s; };
const hex = (c: Rgb) => `#${c.map(v => v.toString(16).padStart(2, '0')).join('')}`;

/** walks a path: start, lines, curves */
function walk(p: SubPath, move: (x: number, y: number) => void, line: (x: number, y: number) => void, curve: (a: number, b: number, c: number, d: number, x: number, y: number) => void) {
    const xy = p.xy;
    move(xy[0], xy[1]);
    let i = 2;
    for (const c of p.curve) {
        if (c) { curve(xy[i], xy[i + 1], xy[i + 2], xy[i + 3], xy[i + 4], xy[i + 5]); i += 6; }
        else { line(xy[i], xy[i + 1]); i += 2; }
    }
}

export function toSvg(d: Drawing, opt: OutputOptions): string {
    const out: string[] = [`<svg xmlns="http://www.w3.org/2000/svg" width="${d.width}" height="${d.height}" viewBox="0 0 ${d.width} ${d.height}">\n`];
    const withGradient = d.layers.filter(l => l.gradient);
    if (withGradient.length) {
        out.push('<defs>\n');
        withGradient.forEach((l, i) => {
            const g = l.gradient!;
            out.push(`<linearGradient id="g${i}" gradientUnits="userSpaceOnUse" x1="${num(g.x1)}" y1="${num(g.y1)}" x2="${num(g.x2)}" y2="${num(g.y2)}">`,
                ...g.stops.map(s => `<stop offset="${num(s.offset)}" stop-color="${hex(s.color)}"/>`), '</linearGradient>\n');
        });
        out.push('</defs>\n');
    }
    if (opt.background) out.push(`<rect width="${d.width}" height="${d.height}" fill="${hex(d.background)}"/>\n`);
    let gradient = 0;
    for (const layer of d.layers) {
        out.push(`<g fill="${layer.gradient ? `url(#g${gradient++})` : hex(layer.color)}">\n`);
        for (const s of layer.shapes) {
            out.push('<path d="');
            for (const p of s.paths) {
                let px = 0, py = 0;
                walk(p,
                    (x, y) => { out.push(`M${num(x)} ${num(y)}`); px = x; py = y; },
                    (x, y) => {
                        // exactly horizontal / vertical lines say so
                        const sx = num(x), sy = num(y);
                        out.push(sy === num(py) ? `H${sx}` : sx === num(px) ? `V${sy}` : `L${sx} ${sy}`);
                        px = x; py = y;
                    },
                    (a, b, c, e, x, y) => { out.push(`C${num(a)} ${num(b)} ${num(c)} ${num(e)} ${num(x)} ${num(y)}`); px = x; py = y; });
                out.push('Z');
            }
            out.push('"/>\n');
        }
        out.push('</g>\n');
    }
    out.push('</svg>\n');
    return out.join('');
}

/**
 * The page as PDF / PostScript operators (both use the same path model). `fill(layer, gradientNumber)` returns what
 * comes before a layer ("set the colour") and what paints one shape after its path is built.
 */
function operators(d: Drawing, opt: OutputOptions, op: { rgb: string; rect: (w: number, h: number) => string;
    paint: (g: Gradient | undefined, index: number) => { before: string; fill: string } }): string {
    const out: string[] = [];
    const col = (c: Rgb) => `${c.map(v => num(v / 255)).join(' ')} ${op.rgb}\n`;
    if (opt.background) out.push(col(d.background), op.rect(d.width, d.height));
    let gradient = 0;
    for (const layer of d.layers) {
        const paint = op.paint(layer.gradient, layer.gradient ? gradient++ : -1);
        out.push(layer.gradient ? paint.before : col(layer.color));
        for (const s of layer.shapes) {
            for (const p of s.paths) {
                walk(p,
                    (x, y) => out.push(`${num(x)} ${num(y)} m\n`),
                    (x, y) => out.push(`${num(x)} ${num(y)} l\n`),
                    (a, b, c, e, x, y) => out.push(`${num(a)} ${num(b)} ${num(c)} ${num(e)} ${num(x)} ${num(y)} c\n`));
                out.push('h\n');
            }
            out.push(`${paint.fill}\n`);
        }
    }
    return out.join('');
}

/**
 * The colour along a gradient as a PDF / PostScript function dictionary: one linear piece between two stops
 * (type 2), several pieces stitched together (type 3). The syntax is the same in both languages.
 */
function shadingFunction(g: Gradient): string {
    const c = (rgb: Rgb) => rgb.map(v => num(v / 255)).join(' ');
    const piece = (a: Rgb, b: Rgb) => `<< /FunctionType 2 /Domain [0 1] /C0 [${c(a)}] /C1 [${c(b)}] /N 1 >>`;
    const st = g.stops;
    if (st.length === 2) return piece(st[0].color, st[1].color);
    const pieces = st.slice(1).map((s, i) => piece(st[i].color, s.color));
    return `<< /FunctionType 3 /Domain [0 1] /Functions [${pieces.join(' ')}] /Bounds [${st.slice(1, -1).map(s => num4(s.offset)).join(' ')}] /Encode [${pieces.map(() => '0 1').join(' ')}] >>`;
}
const num4 = (v: number) => (Math.round(v * 10000) / 10000).toString();
const shading = (g: Gradient) => `<< /ShadingType 2 /ColorSpace /DeviceRGB /Coords [${num(g.x1)} ${num(g.y1)} ${num(g.x2)} ${num(g.y2)}] /Function ${shadingFunction(g)} /Extend [true true] >>`;

export function toEps(d: Drawing, opt: OutputOptions): string {
    const w = d.width * PT, h = d.height * PT;
    const level3 = d.layers.some(l => l.gradient);
    // a gradient: the shape as clipping path, the shading painted through it (language level 3)
    const body = operators(d, opt, {
        rgb: 'rg', rect: (rw, rh) => `0 0 m ${rw} 0 l ${rw} ${rh} l 0 ${rh} l h f\n`,
        paint: g => (g ? { before: '', fill: `gsave clip newpath ${shading(g)} shfill grestore newpath` } : { before: '', fill: 'f' }),
    });
    return [
        '%!PS-Adobe-3.0 EPSF-3.0',
        '%%Creator: UPSCALR',
        `%%BoundingBox: 0 0 ${Math.ceil(w)} ${Math.ceil(h)}`,
        `%%HiResBoundingBox: 0 0 ${num(w)} ${num(h)}`,
        `%%LanguageLevel: ${level3 ? 3 : 2}`,
        '%%Pages: 1',
        '%%EndComments',
        '%%BeginProlog',
        '/m {moveto} bind def /l {lineto} bind def /c {curveto} bind def /h {closepath} bind def',
        '/f {fill} bind def /rg {setrgbcolor} bind def',
        '%%EndProlog',
        '%%Page: 1 1',
        'gsave',
        `0 ${num(h)} translate ${PT} -${PT} scale`,
        body + 'grestore',
        'showpage',
        '%%EOF',
        '',
    ].join('\n');
}

async function deflate(bytes: Uint8Array): Promise<Uint8Array | null> {
    if (typeof CompressionStream === 'undefined') return null;
    const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new CompressionStream('deflate'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** one page, its content compressed where the browser can (otherwise plain); gradients as shading patterns */
export async function toPdf(d: Drawing, opt: OutputOptions): Promise<Uint8Array> {
    const w = d.width * PT, h = d.height * PT;
    const enc = new TextEncoder();
    const gradients = d.layers.filter(l => l.gradient).map(l => l.gradient!);
    const body = `${PT} 0 0 -${PT} 0 ${num(h)} cm\n` + operators(d, opt, {
        rgb: 'rg', rect: (rw, rh) => `0 0 ${rw} ${rh} re f\n`,
        paint: (g, i) => (g ? { before: `/Pattern cs /P${i} scn\n`, fill: 'f' } : { before: '', fill: 'f' }),
    });
    const plain = enc.encode(body);
    const packed = await deflate(plain);
    const content = packed ?? plain;
    const parts: Uint8Array[] = [];
    const offsets: number[] = [];
    let size = 0;
    const put = (x: string | Uint8Array) => { const b = typeof x === 'string' ? enc.encode(x) : x; parts.push(b); size += b.length; };
    const obj = (id: number, text: string) => { offsets[id] = size; put(`${id} 0 obj\n${text}\nendobj\n`); };
    // objects: 1 catalog, 2 pages, 3 page, 4 content, 5 info, 6… one pattern per gradient (a pattern lives in the
    // page's own coordinates, so it carries the same matrix as the content)
    const first = 6, count = first + gradients.length;
    const patterns = gradients.length ? ` /Pattern << ${gradients.map((_, i) => `/P${i} ${first + i} 0 R`).join(' ')} >>` : '';
    put('%PDF-1.4\n%\u00e2\u00e3\u00cf\u00d3\n');
    obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
    obj(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
    obj(3, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${num(w)} ${num(h)}] /Resources <<${patterns} >> /Contents 4 0 R >>`);
    offsets[4] = size;
    put(`4 0 obj\n<< /Length ${content.length}${packed ? ' /Filter /FlateDecode' : ''} >>\nstream\n`);
    put(content);
    put('\nendstream\nendobj\n');
    obj(5, '<< /Producer (UPSCALR) >>');
    gradients.forEach((g, i) => obj(first + i, `<< /Type /Pattern /PatternType 2 /Matrix [${PT} 0 0 -${PT} 0 ${num(h)}] /Shading ${shading(g)} >>`));
    const xref = size;
    put(`xref\n0 ${count}\n0000000000 65535 f \n${Array.from({ length: count - 1 }, (_, i) => `${String(offsets[i + 1]).padStart(10, '0')} 00000 n \n`).join('')}`);
    put(`trailer\n<< /Size ${count} /Root 1 0 R /Info 5 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
    const out = new Uint8Array(size);
    let at = 0;
    for (const b of parts) { out.set(b, at); at += b.length; }
    return out;
}

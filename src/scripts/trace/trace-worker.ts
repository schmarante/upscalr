// Tracer worker (docs/trace.md): keeps the picture and the outlines of the last colour settings, so moving the
// detail / corner sliders only fits the outlines again. One request at a time – the page sends the next one when
// the answer is there (tracer.ts keeps only the newest waiting request).
import { prepare, shape, type Drawing, type Outlines, type PrepareOptions, type ShapeOptions } from './trace.ts';
import { toEps, toPdf, toSvg, VECTOR_FORMATS, type VectorFormat } from './output.ts';

export interface TraceRequest {
    id: number;
    /** a new picture (otherwise the one from before) */
    bitmap?: ImageBitmap;
    prepare: PrepareOptions;
    shape: ShapeOptions;
    /** page colour as a rectangle in the files and the preview */
    background: boolean;
    format: VectorFormat;
}

export interface TraceResponse {
    id: number;
    error?: string;
    width: number;
    height: number;
    /** preview (always SVG) and the file in the chosen format */
    preview: Blob;
    file: Blob;
    /** flat colours found (the page colour included), gradients, shapes, nodes */
    colors: number;
    gradients: number;
    shapes: number;
    nodes: number;
    ms: number;
}

let rgba: Uint8ClampedArray | null = null;
let width = 0, height = 0;
let outlines: Outlines | null = null, outlinesKey = '';
let drawing: Drawing | null = null, drawingKey = '';

async function run(req: TraceRequest): Promise<TraceResponse> {
    const t0 = performance.now();
    if (req.bitmap) {
        width = req.bitmap.width;
        height = req.bitmap.height;
        const canvas = new OffscreenCanvas(width, height);
        const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
        ctx.drawImage(req.bitmap, 0, 0);
        req.bitmap.close();
        rgba = ctx.getImageData(0, 0, width, height).data;
        outlines = drawing = null;
    }
    if (!rgba) throw new Error('no picture');
    const pKey = JSON.stringify(req.prepare);
    if (!outlines || outlinesKey !== pKey) {
        outlines = prepare(rgba, width, height, req.prepare);
        outlinesKey = pKey;
        drawing = null;
    }
    const sKey = JSON.stringify(req.shape);
    if (!drawing || drawingKey !== sKey) {
        drawing = shape(outlines!, req.shape);
        drawingKey = sKey;
    }
    const opt = { background: req.background };
    const svg = new Blob([toSvg(drawing, opt)], { type: VECTOR_FORMATS.svg.mime });
    const file = req.format === 'svg' ? svg
        : new Blob([req.format === 'pdf' ? await toPdf(drawing, opt) as BlobPart : toEps(drawing, opt)], { type: VECTOR_FORMATS[req.format].mime });
    return {
        id: req.id, width, height, preview: svg, file,
        colors: drawing.colors, gradients: drawing.gradients,
        shapes: drawing.shapes, nodes: drawing.nodes, ms: performance.now() - t0,
    };
}

self.onmessage = async (e: MessageEvent<TraceRequest>) => {
    try {
        self.postMessage(await run(e.data));
    } catch (err) {
        self.postMessage({ id: e.data.id, error: String(err) } as TraceResponse);
    }
};

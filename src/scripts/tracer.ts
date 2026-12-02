// Tracer on the page side (docs/trace.md): talks to trace-worker.ts. Requests are not queued – while one runs, only
// the newest waiting one is kept (a slider that moves sends many), so the preview follows the sliders as fast as the
// worker can.
import type { TraceRequest, TraceResponse } from './trace/trace-worker';

export type TraceSettings = Omit<TraceRequest, 'id' | 'bitmap'>;
export type TraceResult = Omit<TraceResponse, 'id' | 'error'>;

export class Tracer {
    private worker: Worker | null = null;
    private nextId = 1;
    private busy = false;
    private waiting: { settings: TraceSettings; bitmap?: ImageBitmap } | null = null;
    /** a picture was sent and not replaced since */
    private loaded = false;

    /** result of the newest request; `busy` changes: onBusy */
    onResult: (r: TraceResult) => void = () => {};
    onError: (message: string) => void = () => {};
    onBusy: (busy: boolean) => void = () => {};

    get working() { return this.busy; }

    /** forget the picture (a new one was opened); results of running requests are dropped */
    reset() {
        this.loaded = false;
        this.waiting?.bitmap?.close();
        this.waiting = null;
        this.nextId++;
    }

    /** trace with these settings; `bitmap` loads a new picture first (otherwise the loaded one is used) */
    request(settings: TraceSettings, bitmap?: () => Promise<ImageBitmap>) {
        if (this.loaded || !bitmap) { this.send(settings); return; }
        this.loaded = true;
        const id = this.nextId;
        bitmap().then(b => {
            if (id !== this.nextId) { b.close(); return; }
            this.send(settings, b);
        }).catch(e => { this.loaded = false; this.onError(String(e)); });
    }

    private send(settings: TraceSettings, bitmap?: ImageBitmap) {
        if (this.busy) {
            // keep a picture that is still waiting to be sent
            this.waiting = { settings, bitmap: bitmap ?? this.waiting?.bitmap };
            return;
        }
        if (!this.worker) {
            this.worker = new Worker(new URL('./trace/trace-worker.ts', import.meta.url), { type: 'module', name: 'upscalr-trace' });
            this.worker.onmessage = (e: MessageEvent<TraceResponse>) => this.done(e.data);
            this.worker.onerror = e => this.done({ id: this.nextId, error: e.message } as TraceResponse);
        }
        this.busy = true;
        this.onBusy(true);
        const req: TraceRequest = { id: this.nextId, ...settings, bitmap };
        this.worker.postMessage(req, bitmap ? [bitmap] : []);
    }

    private done(r: TraceResponse) {
        this.busy = false;
        const next = this.waiting;
        this.waiting = null;
        if (r.id === this.nextId) {
            if (r.error) this.onError(r.error);
            else if (!next) this.onResult(r);
        }
        if (next) this.send(next.settings, next.bitmap);
        else this.onBusy(false);
    }
}

import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Pins the PDF.js 6 API shapes {@link PdfJsEngine} has to hand PDF.js, all of
 * which changed silently rather than loudly in the v4 -> v6 jump: a render is
 * given the canvas, the annotation layer is given its collaborators on the
 * constructor, and a document is torn down through its loading task. PDF.js is
 * faked here (it is the thing under contract, not under test) and the fakes
 * mirror the one behaviour that makes the annotation-layer change a data-loss
 * bug rather than a type error: a missing storage is quietly replaced by a
 * private one.
 */

const { state } = vi.hoisted(() => ({
  state: {
    getDocumentParams: null as Record<string, unknown> | null,
    renderParams: [] as Record<string, unknown>[],
    renderTasks: [] as { onContinue: unknown }[],
    annotationLayerParams: [] as Record<string, unknown>[],
    annotationRenderParams: [] as Record<string, unknown>[],
    textLayerParams: [] as Record<string, unknown>[],
    loadingTasksDestroyed: 0,
    saveError: null as Error | null,
  },
}));

vi.mock('./setupWorker', () => ({
  ensureWorker: () => {},
  pdfWasmUrl: () => 'https://folio.test/pdfjs-wasm/',
}));

vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => {
  class AnnotationStorage {
    private values = new Map<string, unknown>();
    get size(): number {
      return this.values.size;
    }
    setValue(key: string, value: unknown): void {
      this.values.set(key, value);
    }
  }

  function makeViewport(scale: number, rotation = 0) {
    const viewport = {
      scale,
      userUnit: 2,
      rotation,
      width: 100 * scale,
      height: 200 * scale,
      clone: () => makeViewport(scale, rotation),
    };
    return viewport;
  }

  const page = {
    getViewport: ({ scale }: { scale: number }) => makeViewport(scale),
    render: (params: Record<string, unknown>) => {
      state.renderParams.push(params);
      const task = { promise: Promise.resolve(), cancel: () => {}, onContinue: null };
      state.renderTasks.push(task);
      return task;
    },
    getTextContent: async () => ({ items: [], styles: {} }),
    getAnnotations: async () => [],
  };

  return {
    AnnotationMode: { ENABLE: 1, ENABLE_FORMS: 2 },
    GlobalWorkerOptions: { workerSrc: '' },

    getDocument(params: Record<string, unknown>) {
      state.getDocumentParams = params;
      const doc = {
        numPages: 1,
        fingerprints: ['fingerprint'],
        annotationStorage: new AnnotationStorage(),
        getPage: async () => page,
        saveDocument: async () => {
          if (state.saveError) throw state.saveError;
          return new Uint8Array([9, 9, 9]);
        },
        getData: async () => new Uint8Array([1, 2, 3]),
      };
      return {
        promise: Promise.resolve(doc),
        destroy: async () => {
          state.loadingTasksDestroyed += 1;
        },
      };
    },

    TextLayer: class {
      constructor(params: Record<string, unknown>) {
        state.textLayerParams.push(params);
      }
      async render(): Promise<void> {}
    },

    AnnotationLayer: class {
      private storage: AnnotationStorage;
      constructor(params: Record<string, unknown>) {
        state.annotationLayerParams.push(params);
        // Exactly what pdf.js does: no storage passed in means a private one,
        // disconnected from the document, with no error anywhere.
        this.storage = (params.annotationStorage as AnnotationStorage) ?? new AnnotationStorage();
      }
      async render(params: Record<string, unknown>): Promise<void> {
        state.annotationRenderParams.push(params);
        // Stands in for a user typing into a widget: the layer writes through
        // to whichever storage it was constructed with.
        this.storage.setValue('field-1', { value: 'typed' });
      }
    },
  };
});

import { invertKeepingAlpha, PdfJsEngine } from './PdfJsEngine';

/** Keeps real rendering out of these tests; the engine only needs these two to answer. */
function stubCanvas(): void {
  HTMLCanvasElement.prototype.getContext = (() => ({
    save: () => {},
    restore: () => {},
    setTransform: () => {},
    fillRect: () => {},
    globalCompositeOperation: '',
    fillStyle: '',
  })) as unknown as typeof HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.toDataURL = () => 'data:image/png;base64,';
}

async function loadEngine(): Promise<PdfJsEngine> {
  const engine = new PdfJsEngine();
  await engine.loadDocument({ kind: 'bytes', data: new Uint8Array([1, 2, 3]), name: 'a.pdf' });
  return engine;
}

describe('PdfJsEngine on the PDF.js 6 API', () => {
  beforeEach(() => {
    state.getDocumentParams = null;
    state.renderParams = [];
    state.renderTasks = [];
    state.annotationLayerParams = [];
    state.annotationRenderParams = [];
    state.textLayerParams = [];
    state.loadingTasksDestroyed = 0;
    stubCanvas();
  });

  it('tells the worker where the WASM decoders live', async () => {
    await loadEngine();
    expect(state.getDocumentParams?.wasmUrl).toBe('https://folio.test/pdfjs-wasm/');
  });

  it('renders through the canvas, not a bare 2D context', async () => {
    const engine = await loadEngine();
    const canvas = document.createElement('canvas');
    await engine.renderPage(1, { scale: 1, canvas });

    expect(state.renderParams[0].canvas).toBe(canvas);
  });

  it('rasterises to an image through the canvas too', async () => {
    const engine = await loadEngine();
    await engine.renderPageToImage(1, 1);

    expect(state.renderParams[0].canvas).toBeInstanceOf(HTMLCanvasElement);
  });

  it('closes a document by destroying its loading task', async () => {
    const engine = await loadEngine();
    await engine.closeDocument();

    expect(state.loadingTasksDestroyed).toBe(1);
    expect(engine.isReady).toBe(false);
  });

  it('does not destroy the same loading task twice', async () => {
    const engine = await loadEngine();
    await Promise.all([engine.closeDocument(), engine.closeDocument()]);

    expect(state.loadingTasksDestroyed).toBe(1);
  });

  it('gives the annotation layer a link service at construction time', async () => {
    const engine = await loadEngine();
    await engine.renderAnnotationLayer(1, document.createElement('div'), { scale: 1 });

    // A Link annotation calls this during render(); a null link service is the
    // "cannot read properties of null" that used to reject the whole pass.
    const linkService = state.annotationLayerParams[0].linkService as Record<string, unknown>;
    expect(typeof linkService?.getDestinationHash).toBe('function');
  });

  it('binds the annotation layer to the document own storage, so edits are counted', async () => {
    const engine = await loadEngine();
    expect(engine.getPendingEditCount()).toBe(0);

    await engine.renderAnnotationLayer(1, document.createElement('div'), { scale: 1 });

    // Fails if the storage went to render() instead of the constructor: the
    // layer would have written into a private storage and saveDocument() would
    // serialise the field empty.
    expect(engine.getPendingEditCount()).toBe(1);
  });

  it('hands the page render and the forms layer the same widget-canvas map', async () => {
    const engine = await loadEngine();
    const annotationCanvases = new Map();
    const canvas = document.createElement('canvas');
    const container = document.createElement('div');

    await engine.renderPage(1, { scale: 1, canvas, overlayForms: true, annotationCanvases });
    await engine.renderAnnotationLayer(1, container, { scale: 1, annotationCanvases });

    // A null map on either side bakes checkbox glyphs into the page in their
    // load-time state, so ticking a box never shows a check.
    expect(state.renderParams[0].annotationCanvasMap).toBe(annotationCanvases);
    expect(state.annotationLayerParams[0].annotationCanvasMap).toBe(annotationCanvases);
  });

  it('declares the scale the v6 layer CSS reads on both layers', async () => {
    const engine = await loadEngine();
    const textContainer = document.createElement('div');
    const formsContainer = document.createElement('div');

    await engine.renderTextLayer(1, textContainer, { scale: 1.5 });
    await engine.renderAnnotationLayer(1, formsContainer, { scale: 1.5 });

    for (const container of [textContainer, formsContainer]) {
      // scale x the page's /UserUnit, which the fake viewport reports as 2.
      expect(container.style.getPropertyValue('--total-scale-factor')).toBe('3');
      // Without these, setLayerDimensions' round() expression is invalid and
      // the layer box computes to no size at all.
      expect(container.style.getPropertyValue('--scale-round-x')).toBe('1px');
      expect(container.style.getPropertyValue('--scale-round-y')).toBe('1px');
    }
  });

  it('hooks photo drawing only in dark mode', async () => {
    const engine = await loadEngine();
    await engine.renderPage(1, { scale: 1, canvas: document.createElement('canvas') });
    await engine.renderPage(1, {
      scale: 1,
      canvas: document.createElement('canvas'),
      invert: true,
    });

    // The hook itself is exercised against real PDF.js in darkPhotos.test.ts.
    expect(state.renderTasks.map((task) => typeof task.onContinue)).toEqual(['object', 'function']);
  });

  describe('saveDocument', () => {
    beforeEach(() => {
      state.saveError = null;
    });

    it('returns what PDF.js wrote when it succeeds', async () => {
      const engine = await loadEngine();
      expect(Array.from(await engine.saveDocument())).toEqual([9, 9, 9]);
    });

    it('falls back to the original bytes when PDF.js fails and nothing is staged', async () => {
      const engine = await loadEngine();
      state.saveError = new Error('stray )');

      expect(Array.from(await engine.saveDocument())).toEqual([1, 2, 3]);
    });

    it('rethrows when PDF.js fails with form edits staged, so they are never dropped', async () => {
      const engine = await loadEngine();
      await engine.renderAnnotationLayer(1, document.createElement('div'), { scale: 1 });
      expect(engine.getPendingEditCount()).toBe(1);
      state.saveError = new Error('stray )');

      await expect(engine.saveDocument()).rejects.toThrow('stray )');
    });
  });
});

describe('invertKeepingAlpha', () => {
  /** A one-pixel-wide canvas whose 2D context reads and writes `pixels`. */
  function canvasOf(pixels: number[]): HTMLCanvasElement {
    const data = new Uint8ClampedArray(pixels);
    const canvas = document.createElement('canvas');
    canvas.width = pixels.length / 4;
    canvas.height = 1;
    canvas.getContext = (() => ({
      getImageData: () => ({ data }),
      putImageData: () => {},
    })) as unknown as typeof canvas.getContext;
    return canvas;
  }

  it('inverts colour and leaves transparency transparent', () => {
    // A black glyph pixel, then a clear one around it.
    const canvas = canvasOf([0, 0, 0, 255, 0, 0, 0, 0]);
    invertKeepingAlpha(canvas);
    const ctx = canvas.getContext('2d') as unknown as { getImageData: () => ImageData };
    expect([...ctx.getImageData().data]).toEqual([255, 255, 255, 255, 255, 255, 255, 0]);
  });

  it('colours the inverted ink with the reading tint', () => {
    const canvas = canvasOf([0, 0, 0, 255]);
    invertKeepingAlpha(canvas, [240, 185, 80]);
    const ctx = canvas.getContext('2d') as unknown as { getImageData: () => ImageData };
    expect([...ctx.getImageData().data]).toEqual([240, 185, 80, 255]);
  });
});

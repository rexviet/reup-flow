/**
 * What React Flow needs from the browser and jsdom lacks, for the outfit canvas tests only (the
 * global test setup stays untouched): `ResizeObserver` to measure nodes, `DOMMatrixReadOnly` for
 * the zoom, element sizes so a node counts as measured (an unmeasured node is hidden), and
 * `getBBox` for edge labels. Returns the function that puts everything back.
 */
export function stubReactFlowDom(): () => void {
  const g = globalThis as unknown as Record<string, unknown>;
  const saved = { ResizeObserver: g.ResizeObserver, DOMMatrixReadOnly: g.DOMMatrixReadOnly };

  class ResizeObserverStub {
    constructor(private readonly callback: (entries: Array<{ target: object }>, observer: unknown) => void) {}
    observe(target: object) {
      this.callback([{ target }], this);
    }
    unobserve() {}
    disconnect() {}
  }

  class DOMMatrixReadOnlyStub {
    m22: number;
    constructor(transform?: string) {
      const scale = /scale\(([\d.]+)\)/.exec(transform ?? '')?.[1];
      this.m22 = scale !== undefined ? Number(scale) : 1;
    }
  }

  g.ResizeObserver = ResizeObserverStub;
  g.DOMMatrixReadOnly = DOMMatrixReadOnlyStub;

  const proto = window.HTMLElement.prototype;
  const sizes = {
    offsetHeight: Object.getOwnPropertyDescriptor(proto, 'offsetHeight'),
    offsetWidth: Object.getOwnPropertyDescriptor(proto, 'offsetWidth'),
  };
  Object.defineProperty(proto, 'offsetHeight', {
    configurable: true,
    get(this: HTMLElement) {
      return parseFloat(this.style.height) || 100;
    },
  });
  Object.defineProperty(proto, 'offsetWidth', {
    configurable: true,
    get(this: HTMLElement) {
      return parseFloat(this.style.width) || 100;
    },
  });

  const svg = window.SVGElement.prototype as unknown as Record<string, unknown>;
  const getBBox = svg.getBBox;
  svg.getBBox = () => ({ x: 0, y: 0, width: 0, height: 0 });

  return () => {
    g.ResizeObserver = saved.ResizeObserver;
    g.DOMMatrixReadOnly = saved.DOMMatrixReadOnly;
    for (const [key, descriptor] of Object.entries(sizes)) {
      if (descriptor) Object.defineProperty(proto, key, descriptor);
      else delete (proto as unknown as Record<string, unknown>)[key];
    }
    svg.getBBox = getBBox;
  };
}

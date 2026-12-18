export class ContentScriptContext {
  contentScriptName: string;
  options: Record<string, unknown>;
  abortController = new AbortController();

  constructor(contentScriptName: string, options: Record<string, unknown> = {}) {
    this.contentScriptName = contentScriptName;
    this.options = options;
    const msgType = `${chrome.runtime?.id ?? ''}:content:vrc-cs`;
    const isTop = window.self === window.top;
    const seen = new Set<string>();
    let first = true;
    const onMsg = (e: MessageEvent) => {
      const d = e.data as { type?: string; id?: string } | null;
      if (d?.type !== msgType || !d.id || seen.has(d.id)) return;
      seen.add(d.id);
      if (first && isTop) {
        first = false;
        return;
      }
      first = false;
      this.abortController.abort();
    };
    addEventListener('message', onMsg);
    this.onInvalidated(() => removeEventListener('message', onMsg));
    if (isTop) {
      window.postMessage({ type: msgType, id: Math.random().toString(36).slice(2) }, '*');
    }
  }

  get signal(): AbortSignal {
    return this.abortController.signal;
  }

  get isInvalid(): boolean {
    if (chrome.runtime?.id == null) {
      this.abortController.abort();
    }
    return this.signal.aborted;
  }

  get isValid(): boolean {
    return !this.isInvalid;
  }

  onInvalidated(cb: () => void): () => void {
    this.signal.addEventListener('abort', cb);
    return () => this.signal.removeEventListener('abort', cb);
  }
}

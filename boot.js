// Boots the browser-only build: opens the local store, then routes /api/* to the in-page
// API instead of the network, and provides an EventSource backed by the in-page hub.
import { openStore } from './db.js';
import { handle, hub } from './api.js';

const ready = openStore();

const realFetch = window.fetch ? window.fetch.bind(window) : null;

window.fetch = async (input, init = {}) => {
  const raw = typeof input === 'string' ? input : input && input.url ? input.url : String(input);
  const url = new URL(raw, location.href);
  if (!url.pathname.startsWith('/api/')) {
    if (realFetch) return realFetch(input, init);
    throw new Error(`offline: ${raw}`);
  }
  await ready;
  const method = String(init.method || 'GET').toUpperCase();
  let body = {};
  if (init.body) {
    try {
      body = typeof init.body === 'string' ? JSON.parse(init.body) : init.body;
    } catch {
      body = {};
    }
  }
  const out = await handle(method, url.pathname + url.search, body);
  if (out.html !== undefined) {
    return new Response(out.html, { status: out.status, headers: { 'content-type': 'text/html; charset=utf-8' } });
  }
  if (out.text !== undefined) {
    return new Response(out.text, { status: out.status, headers: { 'content-type': 'text/markdown; charset=utf-8' } });
  }
  return new Response(JSON.stringify(out.json ?? {}), {
    status: out.status,
    headers: { 'content-type': 'application/json; charset=utf-8' }
  });
};

class LocalEventSource {
  constructor(url) {
    const m = /\/api\/rooms\/([^/]+)\/stream/.exec(String(url));
    this.roomId = m ? m[1] : null;
    this.onmessage = null;
    this.onopen = null;
    this.onerror = null;
    this.readyState = 0;
    this._unsub = null;
    ready.then(() => {
      this.readyState = 1;
      if (this.onopen) this.onopen({ type: 'open' });
      this._unsub = hub.subscribe(this.roomId, (evt) => {
        if (this.onmessage) this.onmessage({ data: JSON.stringify({ type: evt.type, payload: evt.payload }) });
      });
    });
  }

  close() {
    this.readyState = 2;
    if (this._unsub) this._unsub();
  }
}

window.EventSource = LocalEventSource;
window.__councilReady = ready;

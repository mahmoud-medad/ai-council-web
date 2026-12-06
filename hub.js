// In-page event hub: one channel per room, same broadcast() shape as the server hub.
export class Hub {
  constructor() {
    this.clients = new Map();
    this.log = new Map();
  }

  subscribe(roomId, onEvent) {
    if (!this.clients.has(roomId)) this.clients.set(roomId, new Set());
    const set = this.clients.get(roomId);
    const handler = (type, payload) => onEvent({ type, payload });
    set.add(handler);
    const backlog = this.log.get(roomId) || [];
    for (const evt of backlog.slice(-50)) handler(evt.type, evt.payload);
    return () => set.delete(handler);
  }

  broadcast(roomId, type, payload) {
    if (!this.log.has(roomId)) this.log.set(roomId, []);
    this.log.get(roomId).push({ type, payload });
    for (const handler of this.clients.get(roomId) || []) {
      try {
        handler(type, payload);
      } catch (err) {
        console.error('[hub]', err);
      }
    }
  }
}

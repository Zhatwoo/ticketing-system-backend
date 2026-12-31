import { DurableObject } from 'cloudflare:workers';

/** One per company: tells every open page that something changed. It sleeps between messages, which costs nothing. */
export class Room extends DurableObject {
  fetch(request: Request) {
    if (request.headers.get('upgrade') === 'websocket') {
      const { 0: client, 1: server } = new WebSocketPair();
      this.ctx.acceptWebSocket(server);
      return new Response(null, { status: 101, webSocket: client });
    }
    for (const socket of this.ctx.getWebSockets())
      try {
        socket.send('changed');
      } catch {
        // Already closing.
      }
    return new Response();
  }
}

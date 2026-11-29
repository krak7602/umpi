import { LifecycleCapability } from "agents/lifecycle";
import { isChatSocketUpgrade } from "./transport.js";
import { StateError } from "./store.js";
import { CHAT_SOCKET_TAG, chatAttachment, closeDeviceSockets, sendToActive, type ChatAttachment } from "./chat-socket-fanout.js";

export { CHAT_SOCKET_TAG };

/**
 * A paired phone's live view of the shared conversation. The socket carries {"type":"chat","latest":N} when the
 * conversation grows; the app then reads the new entries through the authenticated chat route. While a reply is
 * written it also carries that reply's text: `speech` frames for a spoken turn, `reply` frames for any other (see
 * speech-relay.ts). Nothing the app sends is read.
 */
export class ChatSocket extends LifecycleCapability {
  constructor(private readonly options: { authenticate(request: Request): Promise<string>; active(deviceId: string): boolean; latest(): number }) { super("umpi-chat-socket"); }

  private sockets(): WebSocket[] { return [...this.lifecycle.sockets.get(CHAT_SOCKET_TAG)]; }
  private attachment(socket: WebSocket): ChatAttachment | undefined { return chatAttachment(socket); }
  async onWebSocketUpgrade({ request }: { request: Request }): Promise<Response | undefined> {
    if (!isChatSocketUpgrade(request)) return undefined;
    let deviceId: string;
    try { deviceId = await this.options.authenticate(request); }
    catch (error) { return Response.json({ error: error instanceof StateError ? error.message : "Invalid chat socket request" }, { status: error instanceof StateError ? error.status : 401 }); }
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    this.lifecycle.sockets.accept(server, [CHAT_SOCKET_TAG]);
    server.serializeAttachment({ kind: CHAT_SOCKET_TAG, deviceId } satisfies ChatAttachment);
    try { server.send(JSON.stringify({ type: "chat", latest: this.options.latest() })); } catch { /* The app reconnects. */ }
    return new Response(null, { status: 101, webSocket: client });
  }
  onWebSocketMessage(socket: WebSocket): boolean { return this.attachment(socket) !== undefined; }
  onWebSocketClose(socket: WebSocket): boolean {
    if (!this.attachment(socket)) return false;
    try { socket.close(1000, "closed"); } catch { /* Already closed. */ }
    return true;
  }
  onWebSocketError(socket: WebSocket): boolean { return this.onWebSocketClose(socket); }
  /** Tells every open app the conversation's newest position. A revoked device's socket is closed, not told. */
  changed(latest: number): number { return sendToActive(this.sockets(), this.options.active, JSON.stringify({ type: "chat", latest })); }
  /**
   * Sends a spoken reply's frame to every open app; each app speaks only the replies to its own messages. A revoked
   * device's socket is closed here too, not only when the chat changes. A failed send leaves the app the finished reply.
   */
  broadcast(frame: object): number { return sendToActive(this.sockets(), this.options.active, JSON.stringify(frame)); }
  /** Closes every open socket of one device, such as when it signs out. Returns how many were closed. */
  closeDevice(deviceId: string, reason = "signed out"): number { return closeDeviceSockets(this.sockets(), deviceId, reason); }
  count(): number { return this.sockets().length; }
}

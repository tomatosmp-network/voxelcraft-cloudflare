type Peer = {
  username: string;
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  health?: number;
  hunger?: number;
  inventory?: unknown;
  hotbar?: unknown[];
};

type Mod = [number, number, number, string | null];

type Attachment = { userId: string; username: string };

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

export class WorldRoom {
  state: DurableObjectState;

  constructor(state: DurableObjectState) {
    this.state = state;
  }

  async fetch(req: Request): Promise<Response> {
    if (req.headers.get('Upgrade') !== 'websocket') {
      return new Response('Expected WebSocket', { status: 426 });
    }

    const url = new URL(req.url);
    const userId = url.searchParams.get('userId') || crypto.randomUUID();
    const username = (url.searchParams.get('username') || 'Player').slice(0, 16);

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];

    // Hibernation API: getWebSockets() ab sahi kaam karega
    this.state.acceptWebSocket(server);
    server.serializeAttachment({ userId, username } satisfies Attachment);

    const peers = (await this.state.storage.get<Record<string, Peer>>('peers')) || {};
    const mods = (await this.state.storage.get<Mod[]>('mods')) || [];

    const players = Object.entries(peers)
      .filter(([id]) => id !== userId)
      .map(([id, p]) => ({ id, ...p }));

    server.send(JSON.stringify({ type: 'welcome', players, mods }));

    const meta: Peer = { username, x: 0, y: 18, z: 0, yaw: 0, pitch: 0 };
    peers[userId] = meta;
    await this.state.storage.put('peers', peers);

    this.sendAll({ type: 'join', player: { id: userId, ...meta } }, server);

    return new Response(null, { status: 101, webSocket: client });
  }

  private sendAll(data: unknown, except?: WebSocket) {
    const payload = JSON.stringify(data);
    for (const ws of this.state.getWebSockets()) {
      if (ws === except) continue;
      try {
        ws.send(payload);
      } catch {}
    }
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    const att = ws.deserializeAttachment() as Attachment | null;
    if (!att) return;
    const { userId, username } = att;

    try {
      const m = JSON.parse(typeof message === 'string' ? message : new TextDecoder().decode(message));
      if (!m || typeof m.type !== 'string') return;

      if (m.type === 'move') {
        const x = Number(m.x);
        const y = Number(m.y);
        const z = Number(m.z);
        if (![x, y, z].every(Number.isFinite)) return;

        const peers = (await this.state.storage.get<Record<string, Peer>>('peers')) || {};
        const old: Peer = peers[userId] || { username, x: 0, y: 18, z: 0, yaw: 0, pitch: 0 };

        peers[userId] = {
          ...old,
          x: clamp(x, -100000, 100000),
          y: clamp(y, -64, 320),
          z: clamp(z, -100000, 100000),
          yaw: Number(m.yaw) || 0,
          pitch: Number(m.pitch) || 0,
        };
        await this.state.storage.put('peers', peers);
        this.sendAll({ type: 'move', id: userId, ...peers[userId] }, ws);
      } else if (m.type === 'block') {
        const a = Number(m.x);
        const b = Number(m.y);
        const c = Number(m.z);
        const block = m.block ?? m.id ?? null;
        if (![a, b, c].every(Number.isInteger)) return;

        const all = (await this.state.storage.get<Mod[]>('mods')) || [];
        const idx = all.findIndex((v) => v[0] === a && v[1] === b && v[2] === c);
        if (idx >= 0) all.splice(idx, 1);
        if (block !== null) all.push([a, b, c, String(block).slice(0, 64)]);
        await this.state.storage.put('mods', all);

        this.sendAll({ type: 'block', x: a, y: b, z: c, blockId: block }, ws);
      } else if (m.type === 'inventory') {
        const peers = (await this.state.storage.get<Record<string, Peer>>('peers')) || {};
        if (peers[userId]) {
          peers[userId] = {
            ...peers[userId],
            health: Number.isFinite(m.health) ? clamp(Math.round(m.health), 0, 20) : 20,
            hunger: Number.isFinite(m.hunger) ? clamp(Math.round(m.hunger), 0, 20) : 20,
            inventory: m.inventory || {},
            hotbar: Array.isArray(m.hotbar) ? m.hotbar.slice(0, 12) : [],
          };
          await this.state.storage.put('peers', peers);
        }
      } else if (m.type === 'chat') {
        const text = String(m.text ?? '').slice(0, 200);
        if (text) this.sendAll({ type: 'chat', id: userId, username, text });
      }
    } catch {
      try {
        ws.send(JSON.stringify({ type: 'error', error: 'Malformed message' }));
      } catch {}
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string, wasClean: boolean) {
    await this.removePlayer(ws);
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, reason);
    } catch {}
  }

  async webSocketError(ws: WebSocket, _error: unknown) {
    await this.removePlayer(ws);
  }

  private async removePlayer(ws: WebSocket) {
    const att = ws.deserializeAttachment() as Attachment | null;
    if (!att) return;

    const peers = (await this.state.storage.get<Record<string, Peer>>('peers')) || {};
    delete peers[att.userId];
    await this.state.storage.put('peers', peers);
    this.sendAll({ type: 'leave', id: att.userId }, ws);
  }
              }

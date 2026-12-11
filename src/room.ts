export interface RoomEnv {
  DB: D1Database;
  WORLD_ROOMS: DurableObjectNamespace;
  SESSION_SECRET: string;
}

type Peer = {
  id: string;
  username: string;
  skinId: string;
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

type Attachment = {
  worldId: string;
  userId: string;
  username: string;
  skinId: string;
  superseded?: boolean;
};

type RateBucket = { count: number; resetAt: number };

const MAX_MODS = 8000;
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

export class WorldRoom {
  state: DurableObjectState;
  env: RoomEnv;

  private worldId = '';
  private peers = new Map<string, Peer>();
  private mods: Map<string, string | null> | null = null;
  private modsDirty = false;
  private chatRates = new Map<string, RateBucket>();
  private blockRates = new Map<string, RateBucket>();

  constructor(state: DurableObjectState, env: RoomEnv) {
    this.state = state;
    this.env = env;
  }

  private checkRate(map: Map<string, RateBucket>, key: string, limit: number, windowMs: number): boolean {
    const now = Date.now();
    const cur = map.get(key);
    if (!cur || now >= cur.resetAt) {
      map.set(key, { count: 1, resetAt: now + windowMs });
      return true;
    }
    if (cur.count >= limit) return false;
    cur.count += 1;
    return true;
  }

  private getActiveSockets(): Array<{ ws: WebSocket; att: Attachment }> {
    const active: Array<{ ws: WebSocket; att: Attachment }> = [];
    for (const ws of this.state.getWebSockets()) {
      const att = ws.deserializeAttachment() as Attachment | null;
      if (!att || att.superseded) continue;
      active.push({ ws, att });
    }
    return active;
  }

  private syncPeersFromSockets() {
    const active = this.getActiveSockets();
    const liveIds = new Set<string>();
    for (const { att } of active) {
      if (att.worldId && !this.worldId) this.worldId = att.worldId;
      liveIds.add(att.userId);
      if (!this.peers.has(att.userId)) {
        this.peers.set(att.userId, {
          id: att.userId,
          username: att.username,
          skinId: att.skinId || 'steve',
          x: 0,
          y: 18,
          z: 0,
          yaw: 0,
          pitch: 0,
        });
      }
    }
    for (const id of Array.from(this.peers.keys())) {
      if (!liveIds.has(id)) this.peers.delete(id);
    }
  }

  private async ensureModsLoaded(worldId: string): Promise<Map<string, string | null>> {
    if (worldId && !this.worldId) this.worldId = worldId;
    if (this.mods) return this.mods;

    const map = new Map<string, string | null>();
    const stored = await this.state.storage.get<Mod[]>('mods');
    if (Array.isArray(stored) && stored.length > 0) {
      for (const entry of stored) {
        if (Array.isArray(entry) && entry.length >= 4) {
          map.set(`${entry[0]},${entry[1]},${entry[2]}`, entry[3] === null ? null : String(entry[3]));
        }
      }
    } else if (this.worldId && this.env?.DB) {
      try {
        const row = await this.env.DB.prepare('SELECT state_json FROM worlds WHERE id = ?')
          .bind(this.worldId)
          .first<{ state_json?: string }>();
        if (row?.state_json) {
          const parsed = JSON.parse(row.state_json);
          if (Array.isArray(parsed.mods)) {
            for (const entry of parsed.mods) {
              if (Array.isArray(entry) && entry.length >= 4) {
                map.set(`${entry[0]},${entry[1]},${entry[2]}`, entry[3] === null ? null : String(entry[3]));
              }
            }
          }
        }
      } catch {
        // Ignore D1 read errors on cold start; room still operates cleanly.
      }
    }

    this.mods = map;
    return map;
  }

  private modsToArray(map: Map<string, string | null>): Mod[] {
    const out: Mod[] = [];
    for (const [key, blockId] of map.entries()) {
      const parts = key.split(',');
      if (parts.length !== 3) continue;
      const x = parseInt(parts[0], 10);
      const y = parseInt(parts[1], 10);
      const z = parseInt(parts[2], 10);
      if (Number.isInteger(x) && Number.isInteger(y) && Number.isInteger(z)) {
        out.push([x, y, z, blockId]);
      }
    }
    return out.length > MAX_MODS ? out.slice(-MAX_MODS) : out;
  }

  private async persistMods(flushToD1: boolean) {
    if (!this.mods) return;
    const arr = this.modsToArray(this.mods);
    await this.state.storage.put('mods', arr);
    this.modsDirty = false;

    if (flushToD1 && this.worldId && this.env?.DB) {
      try {
        const row = await this.env.DB.prepare('SELECT state_json FROM worlds WHERE id = ?')
          .bind(this.worldId)
          .first<{ state_json?: string }>();
        if (row) {
          let prev: Record<string, unknown> = {};
          try {
            prev = JSON.parse(row.state_json || '{}');
          } catch {
            prev = {};
          }
          const next = { ...prev, mods: arr };
          await this.env.DB.prepare('UPDATE worlds SET state_json = ?, updated_at = ? WHERE id = ?')
            .bind(JSON.stringify(next), Date.now(), this.worldId)
            .run();
        }
      } catch {
        // Non-fatal; DO storage still retains latest mods.
      }
    }
  }

  private async scheduleFlush() {
    try {
      const existing = await this.state.storage.getAlarm();
      if (!existing) {
        await this.state.storage.setAlarm(Date.now() + 5000);
      }
    } catch {
      await this.persistMods(false);
    }
  }

  async alarm() {
    if (this.modsDirty) {
      await this.persistMods(true);
    }
  }

  private sendAll(data: unknown, except?: WebSocket) {
    const payload = JSON.stringify(data);
    for (const { ws } of this.getActiveSockets()) {
      if (ws === except) continue;
      try {
        ws.send(payload);
      } catch {
        // Ignore broken sockets; webSocketClose/webSocketError handles cleanup.
      }
    }
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);

    // Internal status endpoint for live online player counts & presence
    if (url.pathname === '/status' && req.method === 'GET') {
      this.syncPeersFromSockets();
      const active = this.getActiveSockets();
      const uniquePlayers = new Map<string, { id: string; username: string; skinId: string }>();
      for (const { att } of active) {
        uniquePlayers.set(att.userId, {
          id: att.userId,
          username: att.username,
          skinId: att.skinId || 'steve',
        });
      }
      const players = Array.from(uniquePlayers.values());
      return new Response(
        JSON.stringify({
          onlinePlayers: players.length,
          players,
          modCount: this.mods ? this.mods.size : 0,
        }),
        { headers: { 'content-type': 'application/json; charset=utf-8' } }
      );
    }

    // Internal endpoint to return live mods when loading a world
    if (url.pathname === '/mods' && req.method === 'GET') {
      const wid = url.searchParams.get('worldId') || this.worldId;
      const modsMap = await this.ensureModsLoaded(wid);
      return new Response(JSON.stringify({ mods: this.modsToArray(modsMap) }), {
        headers: { 'content-type': 'application/json; charset=utf-8' },
      });
    }

    // Internal endpoint to sync saved mods from REST save into active room
    if (url.pathname === '/mods/sync' && req.method === 'POST') {
      try {
        const body = (await req.json()) as { worldId?: string; mods?: Mod[] };
        const modsMap = await this.ensureModsLoaded(body.worldId || this.worldId);
        if (Array.isArray(body.mods)) {
          for (const entry of body.mods) {
            if (Array.isArray(entry) && entry.length >= 4) {
              const x = Number(entry[0]);
              const y = Number(entry[1]);
              const z = Number(entry[2]);
              if (Number.isInteger(x) && Number.isInteger(y) && Number.isInteger(z)) {
                modsMap.set(`${x},${y},${z}`, entry[3] === null ? null : String(entry[3]).slice(0, 64));
              }
            }
          }
          await this.state.storage.put('mods', this.modsToArray(modsMap));
        }
        return new Response(JSON.stringify({ ok: true }), {
          headers: { 'content-type': 'application/json; charset=utf-8' },
        });
      } catch {
        return new Response(JSON.stringify({ error: 'Invalid sync payload' }), { status: 400 });
      }
    }

    // Internal shutdown endpoint when owner deletes the world
    if (url.pathname === '/shutdown' && req.method === 'POST') {
      for (const { ws, att } of this.getActiveSockets()) {
        try {
          ws.serializeAttachment({ ...att, superseded: true } satisfies Attachment);
          ws.send(
            JSON.stringify({
              type: 'kicked',
              code: 'WORLD_DELETED',
              error: 'This world was deleted by its owner.',
            })
          );
          ws.close(4003, 'World deleted');
        } catch {
          // Ignore close errors
        }
      }
      this.peers.clear();
      this.mods = new Map();
      this.modsDirty = false;
      await this.state.storage.deleteAll();
      return new Response(JSON.stringify({ ok: true }), {
        headers: { 'content-type': 'application/json; charset=utf-8' },
      });
    }

    if (req.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('Expected WebSocket', { status: 426 });
    }

    const worldId = url.searchParams.get('worldId') || '';
    const userId = url.searchParams.get('userId') || crypto.randomUUID();
    const username = (url.searchParams.get('username') || 'Player').slice(0, 20);
    const skinId = (url.searchParams.get('skinId') || 'steve').slice(0, 40);
    const maxPlayers = clamp(Number(url.searchParams.get('maxPlayers')) || 16, 2, 32);

    if (worldId) this.worldId = worldId;
    this.syncPeersFromSockets();

    // Check maxPlayers capacity (excluding reconnecting self)
    const distinctOtherUsers = new Set<string>();
    for (const { att } of this.getActiveSockets()) {
      if (att.userId !== userId) distinctOtherUsers.add(att.userId);
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];

    if (distinctOtherUsers.size >= maxPlayers) {
      server.accept();
      try {
        server.send(
          JSON.stringify({
            type: 'error',
            code: 'ROOM_FULL',
            error: `World is full (max ${maxPlayers} players).`,
          })
        );
        server.close(4002, 'World is full');
      } catch {
        // Ignore
      }
      return new Response(null, { status: 101, webSocket: client });
    }

    // Close any older duplicate session for the same userId cleanly
    let replacedExisting = false;
    for (const { ws: oldWs, att: oldAtt } of this.getActiveSockets()) {
      if (oldAtt.userId === userId) {
        replacedExisting = true;
        try {
          oldWs.serializeAttachment({ ...oldAtt, superseded: true } satisfies Attachment);
          oldWs.send(
            JSON.stringify({
              type: 'kicked',
              code: 'DUPLICATE_SESSION',
              error: 'Connected from another tab or device.',
            })
          );
          oldWs.close(4001, 'Duplicate session');
        } catch {
          // Ignore
        }
      }
    }

    // Hibernation API
    this.state.acceptWebSocket(server);
    server.serializeAttachment({ worldId: this.worldId, userId, username, skinId } satisfies Attachment);

    const modsMap = await this.ensureModsLoaded(this.worldId);
    const players = Array.from(this.peers.values()).filter((p) => p.id !== userId);

    const prevPeer = this.peers.get(userId);
    const meta: Peer = {
      id: userId,
      username,
      skinId,
      x: prevPeer?.x ?? 0,
      y: prevPeer?.y ?? 18,
      z: prevPeer?.z ?? 0,
      yaw: prevPeer?.yaw ?? 0,
      pitch: prevPeer?.pitch ?? 0,
      health: prevPeer?.health,
      hunger: prevPeer?.hunger,
      inventory: prevPeer?.inventory,
      hotbar: prevPeer?.hotbar,
    };
    this.peers.set(userId, meta);

    server.send(
      JSON.stringify({
        type: 'welcome',
        players,
        mods: this.modsToArray(modsMap),
        maxPlayers,
      })
    );

    if (!replacedExisting) {
      this.sendAll({ type: 'join', player: meta }, server);
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    const att = ws.deserializeAttachment() as Attachment | null;
    if (!att || att.superseded) return;
    const { userId, username, skinId, worldId } = att;
    if (worldId && !this.worldId) this.worldId = worldId;
    // Rehydrate in-memory peers map immediately after Durable Object hibernation wake-up
    if (this.peers.size === 0) this.syncPeersFromSockets();

    try {
      const raw = typeof message === 'string' ? message : new TextDecoder().decode(message);
      if (raw.length > 65536) return;
      const m = JSON.parse(raw);
      if (!m || typeof m.type !== 'string') return;

      if (m.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
        return;
      }

      if (m.type === 'move') {
        const x = Number(m.x);
        const y = Number(m.y);
        const z = Number(m.z);
        if (![x, y, z].every(Number.isFinite)) return;

        const old = this.peers.get(userId) || {
          id: userId,
          username,
          skinId: skinId || 'steve',
          x: 0,
          y: 18,
          z: 0,
          yaw: 0,
          pitch: 0,
        };
        const updated: Peer = {
          ...old,
          username,
          skinId: skinId || old.skinId || 'steve',
          x: clamp(x, -100000, 100000),
          y: clamp(y, -64, 320),
          z: clamp(z, -100000, 100000),
          yaw: Number.isFinite(Number(m.yaw)) ? Number(m.yaw) : old.yaw,
          pitch: Number.isFinite(Number(m.pitch)) ? clamp(Number(m.pitch), -1.6, 1.6) : old.pitch,
        };
        this.peers.set(userId, updated);
        this.sendAll(
          {
            type: 'move',
            id: userId,
            x: updated.x,
            y: updated.y,
            z: updated.z,
            yaw: updated.yaw,
            pitch: updated.pitch,
          },
          ws
        );
      } else if (m.type === 'block') {
        if (!this.checkRate(this.blockRates, userId, 45, 2000)) {
          ws.send(JSON.stringify({ type: 'error', error: 'Block edits too fast — slow down slightly.' }));
          return;
        }
        const a = Number(m.x);
        const b = Number(m.y);
        const c = Number(m.z);
        if (![a, b, c].every(Number.isInteger)) return;
        if (a < -100000 || a > 100000 || b < -64 || b > 320 || c < -100000 || c > 100000) return;

        // Accept blockId (frontend standard) as well as legacy block / id keys
        const rawBlock =
          m.blockId !== undefined
            ? m.blockId
            : m.block !== undefined
              ? m.block
              : m.id !== undefined
                ? m.id
                : null;
        const block = rawBlock === null || rawBlock === '' ? null : String(rawBlock).slice(0, 64);

        const modsMap = await this.ensureModsLoaded(this.worldId);
        const key = `${a},${b},${c}`;
        // Always record the key (including null for broken natural terrain!)
        if (modsMap.has(key)) modsMap.delete(key);
        modsMap.set(key, block);
        if (modsMap.size > MAX_MODS) {
          const firstKey = modsMap.keys().next().value;
          if (firstKey !== undefined) modsMap.delete(firstKey);
        }

        this.modsDirty = true;
        await this.scheduleFlush();
        this.sendAll({ type: 'block', x: a, y: b, z: c, blockId: block }, ws);
      } else if (m.type === 'inventory') {
        const old = this.peers.get(userId);
        if (old) {
          old.health = Number.isFinite(Number(m.health)) ? clamp(Math.round(Number(m.health)), 0, 20) : 20;
          old.hunger = Number.isFinite(Number(m.hunger)) ? clamp(Math.round(Number(m.hunger)), 0, 20) : 20;
          old.inventory = m.inventory && typeof m.inventory === 'object' ? m.inventory : {};
          old.hotbar = Array.isArray(m.hotbar) ? m.hotbar.slice(0, 12) : [];
        }
      } else if (m.type === 'chat') {
        if (!this.checkRate(this.chatRates, userId, 5, 5000)) {
          ws.send(JSON.stringify({ type: 'error', error: 'You are sending chat messages too quickly.' }));
          return;
        }
        const text = String(m.text ?? '').trim().slice(0, 200);
        if (text) {
          this.sendAll({ type: 'chat', id: userId, username, text });
        }
      }
    } catch {
      try {
        ws.send(JSON.stringify({ type: 'error', error: 'Malformed message' }));
      } catch {
        // Ignore
      }
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string, _wasClean: boolean) {
    await this.removePlayer(ws);
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, reason);
    } catch {
      // Ignore
    }
  }

  async webSocketError(ws: WebSocket, _error: unknown) {
    await this.removePlayer(ws);
  }

  private async removePlayer(ws: WebSocket) {
    const att = ws.deserializeAttachment() as Attachment | null;
    if (!att || att.superseded) return;

    // Only remove peer if no other active socket exists for the same userId
    const stillConnected = this.getActiveSockets().some(
      ({ ws: otherWs, att: otherAtt }) => otherWs !== ws && otherAtt.userId === att.userId
    );
    if (stillConnected) return;

    this.peers.delete(att.userId);
    this.sendAll({ type: 'leave', id: att.userId }, ws);

    if (this.env?.DB) {
      try {
        await this.env.DB.prepare(
          'UPDATE users SET active_world_id = NULL, last_seen_at = ? WHERE id = ? AND active_world_id = ?'
        )
          .bind(Date.now(), att.userId, att.worldId || this.worldId)
          .run();
      } catch {
        // Ignore if optional presence columns are not migrated yet
      }
    }

    // Flush dirty block edits to D1 when the last player disconnects
    if (this.modsDirty && this.getActiveSockets().filter((s) => s.ws !== ws).length === 0) {
      await this.persistMods(true);
    }
  }
}

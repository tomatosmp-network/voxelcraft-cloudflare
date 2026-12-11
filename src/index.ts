export interface Env {
  DB: D1Database;
  WORLD_ROOMS: DurableObjectNamespace;
  SESSION_SECRET: string;
  ASSETS?: Fetcher;
}

type UserRow = {
  id: string;
  username: string;
  friend_code: string;
  password_salt?: string | null;
  password_hash?: string | null;
  is_guest: number;
  skin_id?: string | null;
  coins?: number | null;
  settings_json?: string | null;
  stats_json?: string | null;
  unlocked_packs_json?: string | null;
  last_seen_at?: number | null;
  active_world_id?: string | null;
  created_at: number;
};

type WorldRow = {
  id: string;
  owner_id: string;
  owner_name?: string;
  name: string;
  description?: string;
  seed?: string;
  game_mode?: string;
  difficulty?: string;
  preset?: string;
  visibility?: string;
  max_players?: number;
  state_json?: string;
  updated_at: number;
};

type RoomStatus = {
  onlinePlayers: number;
  players: Array<{ id: string; username: string; skinId: string }>;
  modCount: number;
};

const CORS_HEADERS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'content-type,authorization',
  'access-control-allow-methods': 'GET,POST,PUT,DELETE,OPTIONS',
};

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...CORS_HEADERS },
  });

const uuid = () => crypto.randomUUID();

const b64url = (buf: ArrayBuffer | Uint8Array): string => {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

const unb64url = (s: string): Uint8Array => {
  const padded = s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};

const timingSafeEqual = (a: string, b: string): boolean => {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
};

const parseJson = <T>(raw: string | null | undefined, fallback: T): T => {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
};

function requireSecret(env: Env): string {
  if (!env.SESSION_SECRET || env.SESSION_SECRET.trim().length < 8) {
    throw new Error('Server SESSION_SECRET is not configured. Set it via Cloudflare Worker Secrets.');
  }
  return env.SESSION_SECRET;
}

async function hmacSign(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data));
  return b64url(sig);
}

async function createSessionToken(env: Env, u: UserRow): Promise<string> {
  const secret = requireSecret(env);
  const payloadObj = {
    userId: u.id,
    username: u.username,
    isGuest: !!u.is_guest,
    expiresAt: Date.now() + 7 * 86400000,
  };
  const payload = b64url(new TextEncoder().encode(JSON.stringify(payloadObj)));
  const sig = await hmacSign(secret, payload);
  return `${payload}.${sig}`;
}

async function verifyToken(
  rawToken: string,
  env: Env
): Promise<{ userId: string; username: string; expiresAt: number } | null> {
  if (!rawToken) return null;
  const parts = rawToken.split('.');
  if (parts.length !== 2) return null;
  const [payloadB64, sig] = parts;
  if (!payloadB64 || !sig) return null;

  const secret = requireSecret(env);
  const expected = await hmacSign(secret, payloadB64);
  if (!timingSafeEqual(sig, expected)) return null;

  try {
    const parsed = JSON.parse(new TextDecoder().decode(unb64url(payloadB64)));
    if (!parsed?.userId || typeof parsed.expiresAt !== 'number' || parsed.expiresAt < Date.now()) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

async function authenticateRequest(req: Request, env: Env, ctx?: ExecutionContext): Promise<UserRow | null> {
  const raw = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
  const claims = await verifyToken(raw, env);
  if (!claims) return null;
  const user = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(claims.userId).first<UserRow>();
  if (user) {
    const touch = env.DB.prepare('UPDATE users SET last_seen_at = ? WHERE id = ?')
      .bind(Date.now(), user.id)
      .run()
      .catch(() => {});
    if (ctx) ctx.waitUntil(touch);
  }
  return user || null;
}

async function readJsonBody(req: Request): Promise<Record<string, any>> {
  try {
    const data = await req.json();
    return data && typeof data === 'object' ? (data as Record<string, any>) : {};
  } catch {
    return {};
  }
}

// Cloudflare Workers WebCrypto enforces a hard maximum of 100,000 PBKDF2 iterations.
async function hashPassword(password: string, salt: string): Promise<string> {
  const km = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: new TextEncoder().encode(salt), iterations: 100000, hash: 'SHA-256' },
    km,
    256
  );
  return b64url(bits);
}

function normalizeFriendCode(value: unknown): string {
  // Accept both the stored six-character code (ABC123) and the older UI format (VC-ABC123).
  const raw = String(value ?? '').trim().toUpperCase();
  const withoutPrefix = raw.replace(/^VC\s*[-:]?\s*/, '');
  return withoutPrefix.replace(/[\s-]/g, '');
}

function generateFriendCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += alphabet[bytes[i] % alphabet.length];
  return out;
}

async function generateUniqueFriendCode(db: D1Database): Promise<string> {
  for (let attempt = 0; attempt < 8; attempt++) {
    const candidate = generateFriendCode();
    const existing = await db.prepare('SELECT id FROM users WHERE friend_code = ?').bind(candidate).first();
    if (!existing) return candidate;
  }
  throw new Error('Could not allocate a unique Friend Code. Please try again.');
}

// Never expose password_salt, password_hash, or session secrets
function publicUser(u: UserRow) {
  return {
    id: u.id,
    playerId: u.id,
    username: u.username,
    friendCode: u.friend_code,
    isGuest: !!u.is_guest,
    skinId: u.skin_id || 'steve',
    coins: u.coins || 0,
    settings: parseJson<Record<string, unknown>>(u.settings_json, {}),
    stats: parseJson<Record<string, unknown>>(u.stats_json, {}),
    unlockedPacks: parseJson<string[]>(u.unlocked_packs_json, []),
  };
}

// Per-isolate sliding-window rate limiter for auth & friend spam protection
const rateBuckets = new Map<string, { count: number; resetAt: number }>();
function checkRateLimit(req: Request, bucket: string, limit: number, windowMs: number): boolean {
  const ip = req.headers.get('cf-connecting-ip') || 'unknown';
  const key = `${bucket}:${ip}`;
  const now = Date.now();
  const cur = rateBuckets.get(key);
  if (!cur || now >= cur.resetAt) {
    rateBuckets.set(key, { count: 1, resetAt: now + windowMs });
    return true;
  }
  if (cur.count >= limit) return false;
  cur.count += 1;
  return true;
}

async function getRoomStatus(env: Env, worldId: string): Promise<RoomStatus> {
  try {
    const stub = env.WORLD_ROOMS.get(env.WORLD_ROOMS.idFromName(worldId));
    const res = await stub.fetch('https://room.internal/status');
    if (res.ok) return (await res.json()) as RoomStatus;
  } catch {
    // Fallback if Durable Object has not been woken yet
  }
  return { onlinePlayers: 0, players: [], modCount: 0 };
}

async function hasWorldAccess(db: D1Database, world: WorldRow, userId: string): Promise<boolean> {
  if (world.visibility !== 'private') return true;
  if (world.owner_id === userId) return true;
  const inv = await db
    .prepare('SELECT 1 FROM world_invites WHERE world_id = ? AND user_id = ?')
    .bind(world.id, userId)
    .first();
  return !!inv;
}

function formatWorldSummary(w: WorldRow, onlinePlayers: number, viewerId?: string) {
  return {
    id: w.id,
    name: w.name,
    description: w.description || '',
    ownerId: w.owner_id,
    ownerName: w.owner_name || 'Player',
    isOwner: viewerId ? w.owner_id === viewerId : false,
    seed: w.seed || '1337',
    gameMode: w.game_mode || 'survival',
    difficulty: w.difficulty || 'normal',
    preset: w.preset || 'default',
    visibility: w.visibility || 'public',
    maxPlayers: w.max_players || 16,
    onlinePlayers,
    updatedAt: w.updated_at,
  };
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (req.method === 'OPTIONS') return json({ ok: true });

    const url = new URL(req.url);
    const p = url.pathname;

    try {
      // ------------------------------------------------------------------
      // 1. HEALTH CHECK (Returns real live onlinePlayers & activeWorlds)
      // ------------------------------------------------------------------
      if (p === '/api/compatibility' && req.method === 'GET') {
        return json({
          ok: true,
          service: 'VoxelCraft 3D Cloudflare Backend',
          apiVersion: '2.1.0',
          capabilities: { guestAuth: true, friendCodes: true, worldInvites: true, privateWorlds: true, websocketMultiplayer: true },
          inviteEndpoint: 'POST /api/worlds/:worldId/invite',
          friendCodeFormat: '6 characters; optional legacy VC- prefix accepted',
        });
      }

      if (p === '/api/health' && req.method === 'GET') {
        const recent = await env.DB.prepare(
          'SELECT id FROM worlds ORDER BY updated_at DESC LIMIT 20'
        ).all<{ id: string }>();
        const ids = (recent.results || []).map((r) => r.id);
        const statuses = await Promise.all(ids.map((wid) => getRoomStatus(env, wid)));
        let onlinePlayers = 0;
        let activeWorlds = 0;
        for (const st of statuses) {
          if (st.onlinePlayers > 0) {
            onlinePlayers += st.onlinePlayers;
            activeWorlds += 1;
          }
        }
        return json({
          ok: true,
          service: 'VoxelCraft 3D Cloudflare Backend',
          apiVersion: '2.1.0',
          status: 'online',
          platform: 'Cloudflare Workers + D1 + Durable Objects',
          onlinePlayers,
          activeWorlds,
          timestamp: Date.now(),
        });
      }

      // ------------------------------------------------------------------
      // 2. AUTHENTICATION (Guest, Register, Login, Logout)
      // ------------------------------------------------------------------
      if (p === '/api/auth/guest' && req.method === 'POST') {
        if (!checkRateLimit(req, 'auth', 20, 60000)) {
          return json({ error: 'Too many requests. Please try again in a minute.' }, 429);
        }
        const b = await readJsonBody(req);
        const baseName =
          String(b.username || 'Player')
            .replace(/[^a-zA-Z0-9_-]/g, '')
            .slice(0, 15) || 'Player';
        const friendCode = await generateUniqueFriendCode(env.DB);
        const uid = uuid();
        const skinId = String(b.skinId || 'steve').slice(0, 40);
        const now = Date.now();

        let finalName = `${baseName}_${friendCode.slice(0, 3)}`;
        try {
          await env.DB.prepare(
            'INSERT INTO users(id, username, friend_code, is_guest, skin_id, coins, last_seen_at, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?)'
          )
            .bind(uid, finalName, friendCode, 1, skinId, 0, now, now)
            .run();
        } catch {
          finalName = `${baseName}_${friendCode.slice(0, 4)}`;
          await env.DB.prepare(
            'INSERT INTO users(id, username, friend_code, is_guest, skin_id, coins, last_seen_at, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?)'
          )
            .bind(uid, finalName, friendCode, 1, skinId, 0, now, now)
            .run();
        }

        const u: UserRow = {
          id: uid,
          username: finalName,
          friend_code: friendCode,
          is_guest: 1,
          skin_id: skinId,
          coins: 0,
          settings_json: '{}',
          stats_json: '{}',
          unlocked_packs_json: '[]',
          last_seen_at: now,
          created_at: now,
        };
        const tok = await createSessionToken(env, u);
        return json({ token: tok, user: publicUser(u), player: publicUser(u), isGuest: true }, 201);
      }

      if ((p === '/api/auth/register' || p === '/api/auth/login') && req.method === 'POST') {
        if (!checkRateLimit(req, 'auth', 20, 60000)) {
          return json({ error: 'Too many login attempts. Please wait a minute.' }, 429);
        }
        const b = await readJsonBody(req);
        const username = String(b.username || '').trim();
        const password = String(b.password || '');

        if (username.length < 3 || username.length > 20 || !/^[a-zA-Z0-9_-]+$/.test(username)) {
          return json({ error: 'Username must be 3-20 characters (letters, numbers, _ or -).' }, 400);
        }
        if (password.length < 6 || password.length > 128) {
          return json({ error: 'Password must be 6-128 characters.' }, 400);
        }

        let u: UserRow | null = null;
        if (p.endsWith('register')) {
          const salt = uuid();
          const hash = await hashPassword(password, salt);
          const friendCode = await generateUniqueFriendCode(env.DB);
          const uid = uuid();
          const skinId = String(b.skinId || 'steve').slice(0, 40);
          const now = Date.now();

          try {
            await env.DB.prepare(
              'INSERT INTO users(id, username, friend_code, password_salt, password_hash, is_guest, skin_id, coins, last_seen_at, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
            )
              .bind(uid, username, friendCode, salt, hash, 0, skinId, 0, now, now)
              .run();
          } catch {
            return json({ error: 'Username already taken' }, 409);
          }

          u = {
            id: uid,
            username,
            friend_code: friendCode,
            is_guest: 0,
            skin_id: skinId,
            coins: 0,
            settings_json: '{}',
            stats_json: '{}',
            unlocked_packs_json: '[]',
            last_seen_at: now,
            created_at: now,
          };
        } else {
          u = await env.DB.prepare('SELECT * FROM users WHERE username = ? COLLATE NOCASE')
            .bind(username)
            .first<UserRow>();
          if (!u || !u.password_salt || !u.password_hash) {
            return json({ error: 'Invalid username or password' }, 401);
          }
          const checkHash = await hashPassword(password, u.password_salt);
          if (!timingSafeEqual(checkHash, u.password_hash)) {
            return json({ error: 'Invalid username or password' }, 401);
          }
          ctx.waitUntil(
            env.DB.prepare('UPDATE users SET last_seen_at = ? WHERE id = ?')
              .bind(Date.now(), u.id)
              .run()
              .catch(() => {})
          );
        }

        const tok = await createSessionToken(env, u);
        return json({ token: tok, user: publicUser(u), player: publicUser(u) }, p.endsWith('register') ? 201 : 200);
      }

      if (p === '/api/auth/logout' && req.method === 'POST') {
        const user = await authenticateRequest(req, env, ctx);
        if (user) {
          await env.DB.prepare('UPDATE users SET active_world_id = NULL, last_seen_at = 0 WHERE id = ?')
            .bind(user.id)
            .run();
        }
        return json({ ok: true });
      }

      // ------------------------------------------------------------------
      // 3. WEBSOCKET MULTIPLAYER UPGRADE (/mp)
      // ------------------------------------------------------------------
      if (p === '/mp' && req.headers.get('Upgrade')?.toLowerCase() === 'websocket') {
        const wid = (url.searchParams.get('worldId') || '').trim();
        const rawTok = (url.searchParams.get('token') || '').trim();
        if (!wid) return json({ error: 'Missing worldId' }, 400);

        const claims = await verifyToken(rawTok, env);
        if (!claims) return json({ error: 'Unauthorized or expired token' }, 401);

        const w = await env.DB.prepare('SELECT * FROM worlds WHERE id = ?').bind(wid).first<WorldRow>();
        if (!w) return json({ error: 'World not found' }, 404);

        const allowed = await hasWorldAccess(env.DB, w, claims.userId);
        if (!allowed) return json({ error: 'Private world — invitation required' }, 403);

        const liveUser = await env.DB.prepare('SELECT id, username, skin_id FROM users WHERE id = ?')
          .bind(claims.userId)
          .first<{ id: string; username: string; skin_id?: string }>();
        if (!liveUser) return json({ error: 'Session user not found' }, 401);

        ctx.waitUntil(
          env.DB.prepare('UPDATE users SET active_world_id = ?, last_seen_at = ? WHERE id = ?')
            .bind(wid, Date.now(), liveUser.id)
            .run()
            .catch(() => {})
        );

        const roomUrl = new URL(req.url);
        roomUrl.searchParams.set('worldId', w.id);
        roomUrl.searchParams.set('userId', liveUser.id);
        roomUrl.searchParams.set('username', liveUser.username);
        roomUrl.searchParams.set('skinId', liveUser.skin_id || 'steve');
        roomUrl.searchParams.set('maxPlayers', String(w.max_players || 16));

        const stub = env.WORLD_ROOMS.get(env.WORLD_ROOMS.idFromName(w.id));
        return stub.fetch(new Request(roomUrl.toString(), req));
      }

      // ------------------------------------------------------------------
      // 4. PUBLIC WORLDS & SERVERS (Live Durable Object Counts)
      // ------------------------------------------------------------------
      if (p === '/api/worlds/public' && req.method === 'GET') {
        const rows = await env.DB.prepare(
          "SELECT w.*, u.username AS owner_name FROM worlds w JOIN users u ON u.id = w.owner_id WHERE w.visibility = 'public' ORDER BY w.updated_at DESC LIMIT 25"
        ).all<WorldRow>();

        const list = rows.results || [];
        const statuses = await Promise.all(list.map((w) => getRoomStatus(env, w.id)));
        const worlds = list.map((w, idx) => formatWorldSummary(w, statuses[idx].onlinePlayers));
        return json({ worlds });
      }

      if (p === '/api/servers' && req.method === 'GET') {
        const rows = await env.DB.prepare(
          "SELECT w.*, u.username AS owner_name FROM worlds w JOIN users u ON u.id = w.owner_id WHERE w.visibility = 'public' ORDER BY w.updated_at DESC LIMIT 20"
        ).all<WorldRow>();
        const list = rows.results || [];
        const statuses = await Promise.all(list.map((w) => getRoomStatus(env, w.id)));
        const servers = list.map((w, idx) => ({
          id: w.id,
          name: w.name,
          description: w.description || `${w.game_mode || 'survival'} world by ${w.owner_name || 'Player'}`,
          ownerName: w.owner_name || 'Player',
          players: statuses[idx].onlinePlayers,
          onlinePlayers: statuses[idx].onlinePlayers,
          maxPlayers: w.max_players || 16,
          gameMode: w.game_mode || 'survival',
        }));
        return json({ servers, timestamp: Date.now() });
      }

      // ------------------------------------------------------------------
      // AUTHENTICATED ROUTES
      // ------------------------------------------------------------------
      const user = await authenticateRequest(req, env, ctx);

      if (p === '/api/auth/profile' && req.method === 'GET') {
        if (!user) return json({ error: 'Authentication required' }, 401);
        return json({ user: publicUser(user) });
      }

      if (p === '/api/auth/profile' && req.method === 'PUT') {
        if (!user) return json({ error: 'Authentication required' }, 401);
        const b = await readJsonBody(req);
        const skinId = typeof b.skinId === 'string' ? b.skinId.slice(0, 40) : user.skin_id || 'steve';
        const coins = Number.isFinite(Number(b.coins))
          ? Math.max(0, Math.min(9999999, Math.floor(Number(b.coins))))
          : user.coins || 0;
        const settingsJson =
          b.settings && typeof b.settings === 'object'
            ? JSON.stringify(b.settings).slice(0, 16000)
            : user.settings_json || '{}';
        const statsJson =
          b.stats && typeof b.stats === 'object'
            ? JSON.stringify(b.stats).slice(0, 8000)
            : user.stats_json || '{}';
        const unlockedJson = Array.isArray(b.unlockedPacks)
          ? JSON.stringify(b.unlockedPacks.slice(0, 100)).slice(0, 8000)
          : user.unlocked_packs_json || '[]';

        await env.DB.prepare(
          'UPDATE users SET skin_id = ?, coins = ?, settings_json = ?, stats_json = ?, unlocked_packs_json = ?, last_seen_at = ? WHERE id = ?'
        )
          .bind(skinId, coins, settingsJson, statsJson, unlockedJson, Date.now(), user.id)
          .run();

        const updated = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(user.id).first<UserRow>();
        return json({ ok: true, user: publicUser(updated || user) });
      }

      // ------------------------------------------------------------------
      // 5. FRIENDS SYSTEM (List, Incoming & Outgoing Requests, Send, Respond, Cancel, Remove)
      // ------------------------------------------------------------------
      if (p === '/api/friends' && req.method === 'GET') {
        if (!user) return json({ error: 'Authentication required' }, 401);

        const friendRows = await env.DB.prepare(
          `SELECT u.id, u.username, u.friend_code, u.skin_id, u.last_seen_at, u.active_world_id, w.name AS world_name
           FROM friends f
           JOIN users u ON u.id = f.friend_id
           LEFT JOIN worlds w ON w.id = u.active_world_id
           WHERE f.user_id = ?
           ORDER BY u.username COLLATE NOCASE ASC`
        )
          .bind(user.id)
          .all<any>();

        const rawFriends = friendRows.results || [];
        const worldIdsToCheck = Array.from(
          new Set(rawFriends.map((f: any) => f.active_world_id).filter(Boolean))
        ).slice(0, 20) as string[];
        const roomPresence = new Map<string, Set<string>>();
        await Promise.all(
          worldIdsToCheck.map(async (wid) => {
            const st = await getRoomStatus(env, wid);
            roomPresence.set(wid, new Set(st.players.map((pl) => pl.id)));
          })
        );

        const now = Date.now();
        const friends = rawFriends.map((f: any) => {
          const inActiveRoom = !!(f.active_world_id && roomPresence.get(f.active_world_id)?.has(f.id));
          const recentlySeen = typeof f.last_seen_at === 'number' && now - f.last_seen_at < 120000;
          return {
            id: f.id,
            username: f.username,
            friendCode: f.friend_code,
            skinId: f.skin_id || 'steve',
            online: inActiveRoom || recentlySeen,
            worldId: inActiveRoom ? f.active_world_id : null,
            worldName: inActiveRoom ? f.world_name || 'Online World' : null,
          };
        });

        const [incomingRows, outgoingRows] = await Promise.all([
          env.DB.prepare(
            `SELECT r.id, r.from_id, r.created_at, u.username, u.friend_code
             FROM friend_requests r
             JOIN users u ON u.id = r.from_id
             WHERE r.to_id = ? AND r.status = 'pending'
             ORDER BY r.created_at DESC`
          )
            .bind(user.id)
            .all<any>(),
          env.DB.prepare(
            `SELECT r.id, r.to_id, r.created_at, u.username, u.friend_code
             FROM friend_requests r
             JOIN users u ON u.id = r.to_id
             WHERE r.from_id = ? AND r.status = 'pending'
             ORDER BY r.created_at DESC`
          )
            .bind(user.id)
            .all<any>(),
        ]);

        return json({
          friendCode: user.friend_code,
          friends,
          incomingRequests: incomingRows.results || [],
          outgoingRequests: outgoingRows.results || [],
        });
      }

      if (p === '/api/friends/request' && req.method === 'POST') {
        if (!user) return json({ error: 'Authentication required' }, 401);
        if (!checkRateLimit(req, 'friends', 15, 60000)) {
          return json({ error: 'Too many friend requests. Please wait a moment.' }, 429);
        }
        const b = await readJsonBody(req);
        const targetCode = normalizeFriendCode(b.friendCode);
        if (!/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/.test(targetCode)) {
          return json({ error: 'Enter the player’s 6-character Friend Code (for example ABC234 or VC-ABC234).' }, 400);
        }

        const target = await env.DB.prepare('SELECT id, username, friend_code FROM users WHERE UPPER(friend_code) = ?')
          .bind(targetCode)
          .first<{ id: string; username: string; friend_code: string }>();
        if (!target) return json({ error: 'No player found with that Friend Code.' }, 404);
        if (target.id === user.id) return json({ error: 'You cannot add yourself as a friend.' }, 400);

        const alreadyFriend = await env.DB.prepare('SELECT 1 FROM friends WHERE user_id = ? AND friend_id = ?')
          .bind(user.id, target.id)
          .first();
        if (alreadyFriend) return json({ error: `You are already friends with ${target.username}.` }, 409);

        // Auto-accept if target already sent a pending request to caller
        const reverseReq = await env.DB.prepare(
          "SELECT id FROM friend_requests WHERE from_id = ? AND to_id = ? AND status = 'pending'"
        )
          .bind(target.id, user.id)
          .first<{ id: string }>();
        const now = Date.now();
        if (reverseReq) {
          await env.DB.batch([
            env.DB.prepare("UPDATE friend_requests SET status = 'accepted' WHERE id = ?").bind(reverseReq.id),
            env.DB.prepare('INSERT OR IGNORE INTO friends(user_id, friend_id, created_at) VALUES(?, ?, ?)').bind(
              user.id,
              target.id,
              now
            ),
            env.DB.prepare('INSERT OR IGNORE INTO friends(user_id, friend_id, created_at) VALUES(?, ?, ?)').bind(
              target.id,
              user.id,
              now
            ),
          ]);
          return json({ ok: true, accepted: true, target: { id: target.id, username: target.username } });
        }

        const existingReq = await env.DB.prepare(
          "SELECT id FROM friend_requests WHERE from_id = ? AND to_id = ? AND status = 'pending'"
        )
          .bind(user.id, target.id)
          .first();
        if (existingReq) return json({ error: 'Friend request already sent.' }, 409);

        const requestId = uuid();
        await env.DB.prepare(
          "INSERT INTO friend_requests(id, from_id, to_id, status, created_at) VALUES(?, ?, ?, 'pending', ?)"
        )
          .bind(requestId, user.id, target.id, now)
          .run();

        return json({ ok: true, requestId, target: { id: target.id, username: target.username } }, 201);
      }

      const frRespondMatch = p.match(/^\/api\/friends\/requests\/([^/]+)\/respond$/);
      if (frRespondMatch && req.method === 'POST') {
        if (!user) return json({ error: 'Authentication required' }, 401);
        const reqId = decodeURIComponent(frRespondMatch[1]);
        const b = await readJsonBody(req);
        const action = String(b.action || '').toLowerCase();
        if (action !== 'accept' && action !== 'reject') {
          return json({ error: 'Action must be accept or reject.' }, 400);
        }

        const fr = await env.DB.prepare(
          "SELECT id, from_id, to_id FROM friend_requests WHERE id = ? AND to_id = ? AND status = 'pending'"
        )
          .bind(reqId, user.id)
          .first<{ id: string; from_id: string; to_id: string }>();
        if (!fr) return json({ error: 'Friend request not found.' }, 404);

        const now = Date.now();
        if (action === 'accept') {
          await env.DB.batch([
            env.DB.prepare("UPDATE friend_requests SET status = 'accepted' WHERE id = ?").bind(fr.id),
            env.DB.prepare('INSERT OR IGNORE INTO friends(user_id, friend_id, created_at) VALUES(?, ?, ?)').bind(
              fr.from_id,
              fr.to_id,
              now
            ),
            env.DB.prepare('INSERT OR IGNORE INTO friends(user_id, friend_id, created_at) VALUES(?, ?, ?)').bind(
              fr.to_id,
              fr.from_id,
              now
            ),
          ]);
        } else {
          await env.DB.prepare("UPDATE friend_requests SET status = 'rejected' WHERE id = ?").bind(fr.id).run();
        }
        return json({ ok: true, status: action === 'accept' ? 'accepted' : 'rejected' });
      }

      // Cancel outgoing friend request
      const frCancelMatch = p.match(/^\/api\/friends\/requests\/([^/]+)$/);
      if (frCancelMatch && req.method === 'DELETE') {
        if (!user) return json({ error: 'Authentication required' }, 401);
        const reqId = decodeURIComponent(frCancelMatch[1]);
        const existing = await env.DB.prepare(
          "SELECT id FROM friend_requests WHERE id = ? AND from_id = ? AND status = 'pending'"
        )
          .bind(reqId, user.id)
          .first<{ id: string }>();
        if (!existing) return json({ error: 'Outgoing pending request not found.' }, 404);
        await env.DB.prepare('DELETE FROM friend_requests WHERE id = ?').bind(existing.id).run();
        return json({ ok: true, status: 'cancelled' });
      }

      const delFriendMatch = p.match(/^\/api\/friends\/([^/]+)$/);
      if (delFriendMatch && req.method === 'DELETE') {
        if (!user) return json({ error: 'Authentication required' }, 401);
        const friendId = decodeURIComponent(delFriendMatch[1]);
        await env.DB.batch([
          env.DB.prepare('DELETE FROM friends WHERE user_id = ? AND friend_id = ?').bind(user.id, friendId),
          env.DB.prepare('DELETE FROM friends WHERE user_id = ? AND friend_id = ?').bind(friendId, user.id),
        ]);
        return json({ ok: true });
      }

      // ------------------------------------------------------------------
      // 6. WORLD MANAGEMENT & PRIVATE WORLD INVITATIONS
      // ------------------------------------------------------------------
      // List pending world invitations for the authenticated user
      if (p === '/api/worlds/invites' && req.method === 'GET') {
        if (!user) return json({ error: 'Authentication required' }, 401);
        const rows = await env.DB.prepare(
          `SELECT wi.world_id, wi.invited_by, wi.created_at,
                  w.name AS world_name, w.game_mode, w.visibility, w.max_players,
                  u.username AS inviter_name, u.friend_code AS inviter_code
           FROM world_invites wi
           JOIN worlds w ON w.id = wi.world_id
           JOIN users u ON u.id = wi.invited_by
           LEFT JOIN world_players wp ON wp.world_id = wi.world_id AND wp.user_id = wi.user_id
           WHERE wi.user_id = ? AND wp.user_id IS NULL
           ORDER BY wi.created_at DESC`
        )
          .bind(user.id)
          .all<any>();

        const invites = (rows.results || []).map((r: any) => ({
          worldId: r.world_id,
          worldName: r.world_name,
          gameMode: r.game_mode || 'survival',
          visibility: r.visibility || 'private',
          maxPlayers: r.max_players || 16,
          invitedBy: r.invited_by,
          inviterName: r.inviter_name,
          inviterCode: r.inviter_code,
          createdAt: r.created_at,
        }));
        return json({ invites });
      }

      if (p === '/api/worlds' && req.method === 'GET') {
        if (!user) return json({ error: 'Authentication required' }, 401);

        const rows = await env.DB.prepare(
          `SELECT DISTINCT w.*, u.username AS owner_name
           FROM worlds w
           JOIN users u ON u.id = w.owner_id
           LEFT JOIN world_invites wi ON wi.world_id = w.id AND wi.user_id = ?
           WHERE w.owner_id = ? OR wi.user_id = ?
           ORDER BY w.updated_at DESC
           LIMIT 25`
        )
          .bind(user.id, user.id, user.id)
          .all<WorldRow>();

        const list = rows.results || [];
        const statuses = await Promise.all(list.map((w) => getRoomStatus(env, w.id)));
        const worlds = list.map((w, idx) => formatWorldSummary(w, statuses[idx].onlinePlayers, user.id));
        return json({ worlds });
      }

      if (p === '/api/worlds' && req.method === 'POST') {
        if (!user) return json({ error: 'Authentication required' }, 401);
        const b = await readJsonBody(req);
        const wid = uuid();
        const name = String(b.name || 'My World').trim().slice(0, 40) || 'My World';
        const description = String(b.description || '').trim().slice(0, 160);
        const seed = String(b.seed || '1337').slice(0, 32);
        const gameMode = b.gameMode === 'creative' ? 'creative' : 'survival';
        const difficulty = ['peaceful', 'easy', 'normal', 'hard'].includes(String(b.difficulty))
          ? String(b.difficulty)
          : 'normal';
        const preset = String(b.preset || 'multibiome').slice(0, 32);
        const visibility = b.visibility === 'private' ? 'private' : 'public';
        const maxPlayers = Math.min(32, Math.max(2, Number(b.maxPlayers) || 8));
        const now = Date.now();

        await env.DB.prepare(
          'INSERT INTO worlds(id, owner_id, name, description, seed, game_mode, difficulty, preset, visibility, max_players, state_json, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        )
          .bind(wid, user.id, name, description, seed, gameMode, difficulty, preset, visibility, maxPlayers, '{}', now)
          .run();

        return json(
          {
            world: {
              id: wid,
              name,
              description,
              ownerId: user.id,
              ownerName: user.username,
              isOwner: true,
              seed,
              gameMode,
              difficulty,
              preset,
              visibility,
              maxPlayers,
              onlinePlayers: 0,
              updatedAt: now,
            },
          },
          201
        );
      }

      // Accept or reject a private world invitation
      const worldInvRespondMatch = p.match(/^\/api\/worlds\/([^/]+)\/invite\/respond$/);
      if (worldInvRespondMatch && req.method === 'POST') {
        if (!user) return json({ error: 'Authentication required' }, 401);
        const wid = decodeURIComponent(worldInvRespondMatch[1]);
        const b = await readJsonBody(req);
        const action = String(b.action || '').toLowerCase();
        if (action !== 'accept' && action !== 'reject') {
          return json({ error: 'Action must be accept or reject.' }, 400);
        }

        const inv = await env.DB.prepare(
          'SELECT world_id, user_id FROM world_invites WHERE world_id = ? AND user_id = ?'
        )
          .bind(wid, user.id)
          .first<{ world_id: string; user_id: string }>();
        if (!inv) return json({ error: 'World invitation not found.' }, 404);

        if (action === 'accept') {
          await env.DB.prepare(
            'INSERT OR IGNORE INTO world_players(world_id, user_id, state_json, updated_at) VALUES(?, ?, ?, ?)'
          )
            .bind(wid, user.id, '{}', Date.now())
            .run();
          return json({ ok: true, status: 'accepted', worldId: wid });
        } else {
          await env.DB.prepare('DELETE FROM world_invites WHERE world_id = ? AND user_id = ?')
            .bind(wid, user.id)
            .run();
          return json({ ok: true, status: 'rejected', worldId: wid });
        }
      }

      const wm = p.match(/^\/api\/worlds\/([^/]+)(?:\/(save|invite))?$/);
      if (wm) {
        if (!user) return json({ error: 'Authentication required' }, 401);
        const wid = decodeURIComponent(wm[1]);
        const subAction = wm[2] || '';

        const w = await env.DB.prepare(
          'SELECT w.*, u.username AS owner_name FROM worlds w JOIN users u ON u.id = w.owner_id WHERE w.id = ?'
        )
          .bind(wid)
          .first<WorldRow>();
        if (!w) return json({ error: 'World not found' }, 404);

        // DELETE /api/worlds/:id (Owner only)
        if (!subAction && req.method === 'DELETE') {
          if (w.owner_id !== user.id) return json({ error: 'Only the world owner can delete this world.' }, 403);
          try {
            const stub = env.WORLD_ROOMS.get(env.WORLD_ROOMS.idFromName(wid));
            await stub.fetch('https://room.internal/shutdown', { method: 'POST' });
          } catch {
            // Non-fatal
          }
          await env.DB.batch([
            env.DB.prepare('DELETE FROM world_invites WHERE world_id = ?').bind(wid),
            env.DB.prepare('DELETE FROM world_players WHERE world_id = ?').bind(wid),
            env.DB.prepare('DELETE FROM worlds WHERE id = ?').bind(wid),
          ]);
          return json({ ok: true });
        }

        // POST /api/worlds/:id/invite (Owner only)
        if (subAction === 'invite' && req.method === 'POST') {
          if (!checkRateLimit(req, 'world-invites', 20, 60000)) {
            return json({ error: 'Too many world invitations. Please wait a minute.' }, 429);
          }
          if (w.owner_id !== user.id) return json({ error: 'Only the world owner can invite players.' }, 403);
          const b = await readJsonBody(req);
          const friendCode = normalizeFriendCode(b.friendCode);
          if (!/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/.test(friendCode)) {
            return json({ error: 'Enter the player’s 6-character Friend Code (for example ABC234 or VC-ABC234).' }, 400);
          }
          const target = await env.DB.prepare('SELECT id, username, friend_code FROM users WHERE UPPER(friend_code) = ?')
            .bind(friendCode)
            .first<{ id: string; username: string; friend_code: string }>();
          if (!target) return json({ error: 'No player found with that Friend Code.' }, 404);
          if (target.id === user.id) return json({ error: 'You already own this world.' }, 400);

          await env.DB.prepare(
            'INSERT OR REPLACE INTO world_invites(world_id, user_id, invited_by, created_at) VALUES(?, ?, ?, ?)'
          )
            .bind(wid, target.id, user.id, Date.now())
            .run();

          return json({
            ok: true,
            invited: { id: target.id, username: target.username, friendCode: target.friend_code },
          });
        }

        // Access control for GET and PUT /save
        const allowed = await hasWorldAccess(env.DB, w, user.id);
        if (!allowed) return json({ error: 'Forbidden — private world requires an invitation.' }, 403);

        // PUT /api/worlds/:id/save (Saves caller's world_players state + merges world mods)
        if (subAction === 'save' && req.method === 'PUT') {
          const b = await readJsonBody(req);
          const now = Date.now();

          const playerState = {
            pos: b.pos && typeof b.pos.x === 'number' ? b.pos : null,
            yaw: Number.isFinite(Number(b.yaw)) ? Number(b.yaw) : 0,
            pitch: Number.isFinite(Number(b.pitch)) ? Number(b.pitch) : 0,
            health: Number.isFinite(Number(b.health)) ? Math.max(0, Math.min(20, Number(b.health))) : 20,
            hunger: Number.isFinite(Number(b.hunger)) ? Math.max(0, Math.min(20, Number(b.hunger))) : 20,
            inventory: b.inventory && typeof b.inventory === 'object' ? b.inventory : null,
            hotbar: Array.isArray(b.hotbar) ? b.hotbar.slice(0, 12) : null,
          };

          await env.DB.prepare(
            'INSERT OR REPLACE INTO world_players(world_id, user_id, state_json, updated_at) VALUES(?, ?, ?, ?)'
          )
            .bind(wid, user.id, JSON.stringify(playerState), now)
            .run();

          const prev = parseJson<Record<string, any>>(w.state_json, {});
          const mergedModsMap = new Map<string, string | null>();
          if (Array.isArray(prev.mods)) {
            for (const entry of prev.mods) {
              if (Array.isArray(entry) && entry.length >= 4) {
                mergedModsMap.set(`${entry[0]},${entry[1]},${entry[2]}`, entry[3]);
              }
            }
          }
          if (Array.isArray(b.mods)) {
            for (const entry of b.mods.slice(-8000)) {
              if (Array.isArray(entry) && entry.length >= 4) {
                const x = Number(entry[0]);
                const y = Number(entry[1]);
                const z = Number(entry[2]);
                if (Number.isInteger(x) && Number.isInteger(y) && Number.isInteger(z)) {
                  mergedModsMap.set(`${x},${y},${z}`, entry[3] === null ? null : String(entry[3]).slice(0, 64));
                }
              }
            }
          }

          const mergedMods: Array<[number, number, number, string | null]> = [];
          for (const [k, v] of mergedModsMap.entries()) {
            const parts = k.split(',');
            mergedMods.push([parseInt(parts[0], 10), parseInt(parts[1], 10), parseInt(parts[2], 10), v]);
          }
          const finalMods = mergedMods.slice(-8000);

          const nextWorldState: Record<string, any> = {
            ...prev,
            mods: finalMods,
          };
          if (w.owner_id === user.id) {
            if (typeof b.dayTime === 'number') nextWorldState.dayTime = b.dayTime;
            if (typeof b.weatherIdx === 'number') nextWorldState.weatherIdx = b.weatherIdx;
            if (playerState.pos) nextWorldState.pos = playerState.pos;
            nextWorldState.yaw = playerState.yaw;
            nextWorldState.pitch = playerState.pitch;
            nextWorldState.health = playerState.health;
            nextWorldState.hunger = playerState.hunger;
            nextWorldState.inventory = playerState.inventory;
            nextWorldState.hotbar = playerState.hotbar;
          }

          await env.DB.prepare('UPDATE worlds SET state_json = ?, updated_at = ? WHERE id = ?')
            .bind(JSON.stringify(nextWorldState), now, wid)
            .run();

          if (Array.isArray(b.mods) && b.mods.length > 0) {
            try {
              const stub = env.WORLD_ROOMS.get(env.WORLD_ROOMS.idFromName(wid));
              await stub.fetch('https://room.internal/mods/sync', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ worldId: wid, mods: finalMods }),
              });
            } catch {
              // Non-fatal
            }
          }

          return json({ ok: true });
        }

        // GET /api/worlds/:id (Load world + caller's world_players state + live mods)
        if (!subAction && req.method === 'GET') {
          const worldState = parseJson<Record<string, any>>(w.state_json, {});
          const playerRow = await env.DB.prepare(
            'SELECT state_json FROM world_players WHERE world_id = ? AND user_id = ?'
          )
            .bind(wid, user.id)
            .first<{ state_json?: string }>();

          const ps = playerRow?.state_json
            ? parseJson<Record<string, any>>(playerRow.state_json, {})
            : w.owner_id === user.id
              ? worldState
              : {};

          let mods = Array.isArray(worldState.mods) ? worldState.mods : [];
          try {
            const stub = env.WORLD_ROOMS.get(env.WORLD_ROOMS.idFromName(wid));
            const liveRes = await stub.fetch(`https://room.internal/mods?worldId=${encodeURIComponent(wid)}`);
            if (liveRes.ok) {
              const liveData = (await liveRes.json()) as { mods?: unknown[] };
              if (Array.isArray(liveData.mods) && liveData.mods.length >= mods.length) {
                mods = liveData.mods;
              }
            }
          } catch {
            // Fallback to D1 mods
          }

          return json({
            world: {
              id: w.id,
              name: w.name,
              description: w.description || '',
              infinite: true,
              seed: w.seed || '1337',
              gameMode: w.game_mode || 'survival',
              difficulty: w.difficulty || 'normal',
              preset: w.preset || 'multibiome',
              visibility: w.visibility || 'public',
              maxPlayers: w.max_players || 16,
              ownerId: w.owner_id,
              ownerName: w.owner_name || 'Player',
              isOwner: w.owner_id === user.id,
              pos: ps.pos && typeof ps.pos.x === 'number' ? ps.pos : null,
              yaw: typeof ps.yaw === 'number' ? ps.yaw : 0,
              pitch: typeof ps.pitch === 'number' ? ps.pitch : 0,
              health: typeof ps.health === 'number' ? ps.health : 20,
              hunger: typeof ps.hunger === 'number' ? ps.hunger : 20,
              inventory: ps.inventory || null,
              hotbar: Array.isArray(ps.hotbar) ? ps.hotbar : null,
              dayTime: typeof worldState.dayTime === 'number' ? worldState.dayTime : undefined,
              weatherIdx: typeof worldState.weatherIdx === 'number' ? worldState.weatherIdx : undefined,
              mods,
            },
          });
        }
      }

      if (p.startsWith('/api/')) {
        return json({ error: 'Endpoint not found on this VoxelCraft backend. Deploy the latest src/index.ts Worker code.', path: p, method: req.method }, 404);
      }

      if (env.ASSETS) {
        return env.ASSETS.fetch(req);
      }

      return json({ ok: true, name: 'VoxelCraft 3D Cloudflare Backend' });
    } catch (e) {
      return json({ error: (e as Error).message || 'Internal server error' }, 500);
    }
  },
};

export { WorldRoom } from './room';

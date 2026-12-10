# VoxelCraft Cloudflare Backend (migration starter)

This is a Cloudflare Workers + Durable Objects port starter, not a byte-for-byte Colyseus deployment. It replaces the Node/Express server with a Worker and one Durable Object per world.

## Important status
- Implemented: `/api/health`, guest/register/login, profile GET, public/user world list, create/get/save world, `/mp` WebSocket route, basic `welcome/join/leave/move/block/inventory/chat` broadcast.
- Not yet ported: friends endpoints, invite/delete world, full Colyseus SDK `voxel_world` protocol, robust reconnect/duplicate-session rules, presence/server browser counts, per-message rate limiting, persistent WebSocket player state across DO restarts, full HTML payload compatibility validation.
- This is an MVP migration scaffold. Do not publish as production-ready until the remaining items are ported and the actual HTML is tested against it.

## Deploy from Android
1. Create a Cloudflare D1 database named `voxelcraft-db` in Dashboard > Storage & databases > D1 SQL Database.
2. Copy its database ID into `wrangler.toml` replacing `REPLACE_WITH_D1_DATABASE_ID`.
3. In D1 Console, run `database/schema.sql`.
4. Upload this folder to a GitHub repository (exclude `.git`, `node_modules`, `.env`).
5. Cloudflare > Workers & Pages > Create application > From Git repository. Select repo.
6. Build command: `npm run typecheck`; Deploy command: `npx wrangler deploy`.
7. In Worker Settings > Variables and Secrets, add `SESSION_SECRET` as a secret with at least 32 random characters.
8. Deploy, then test `https://<worker>.<account>.workers.dev/api/health`.

## Notes
- Keep `SESSION_SECRET` secret. Never put it in HTML or a public repository.
- Free plan quotas and Durable Objects billing/availability can change. Check the account's displayed limits before deployment. No always-on guarantee.
- The `/mp` bridge uses a simplified protocol. Compare message field names with your HTML before using it with players.

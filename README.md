# VoxelCraft 3D — Cloudflare Workers + D1 + Durable Objects

Complete full-stack project for **VoxelCraft 3D** (`voxelcraft-server`).

- **Worker Name**: `voxelcraft-server`
- **Worker URL**: `https://voxelcraft-server.himanshu0968singhgimail-com.workers.dev/`
- **D1 Database**: `voxelcraft-db` (`26f3b718-5da7-4dce-95dd-09d3557c7355`)
- **Durable Object**: `WORLD_ROOMS` (`WorldRoom`)

## 1. Existing database — IMPORTANT

The owner has already applied `migration.sql` to the existing `voxelcraft-db` database. **Do not run it again**: its `ALTER TABLE ... ADD COLUMN` statements are a one-time upgrade and can fail with duplicate-column errors if repeated. Keep the file in GitHub as a record only.

For a brand-new empty database only, use `schema.sql` once to create the full schema. Do not run `schema.sql` over an existing live database as a substitute for a reviewed migration.

## 2. Verify Worker Secret

Make sure `SESSION_SECRET` is configured in **Workers & Pages → `voxelcraft-server` → Settings → Variables and Secrets** (Type: **Secret**, at least 32 random characters), or via CLI:

```bash
npx wrangler secret put SESSION_SECRET
```

Never place `SESSION_SECRET` in `wrangler.toml` or `public/index.html`.

## 3. Deploy to Cloudflare

Push the updated files (`wrangler.toml`, `src/index.ts`, `src/room.ts`, `public/index.html`, `package.json`, `tsconfig.json`, `schema.sql`, `migration.sql`) to your GitHub repo (`tomatosmp-network/voxelcraft-cloudflare`) or run:

```bash
npm install
npm run typecheck
npm run deploy
```

> **Important**: Delete the old capital-`I` `src/Index.ts` if it still exists in your GitHub repository so only `src/index.ts` remains.

## 4. Minecraft compatibility status

This release supports **VoxelCraft multiplayer only** (this Worker API, D1, Durable Objects, and VoxelCraft World IDs). It does **not** implement the Minecraft Java or Bedrock network protocol. Standard Minecraft `IP:port` servers cannot be joined from this build. The read-only endpoint `/api/compatibility` reports these capabilities explicitly.

A real Bedrock/Java bridge is a separate engineering project: protocol handshake, authentication, packet translation, world/block/entity mapping, version handling, and a persistent gateway process. Do not advertise Minecraft server compatibility until that gateway and in-game client have been implemented and tested.

## 5. Deploy and post-deploy verification

After uploading the changed files to the existing GitHub repository, deploy the Worker. **Do not change the D1 database ID, Durable Object binding, or re-run the migration.** Verify the compatibility endpoint first:

- `/api/health` should return `ok: true`.
- `/api/compatibility` should return `voxelcraftMultiplayer: true`, `minecraftJava: false`, and `minecraftBedrock: false`.


- [ ] `GET https://voxelcraft-server.himanshu0968singhgimail-com.workers.dev/api/health` returns `{"ok": true, ...}`
- [ ] Register & Login with username + password works (PBKDF2 100k iterations)
- [ ] Guest login assigns a unique username & 6-character Friend Code
- [ ] Two devices/tabs join the same Public World: both see each other's 3D avatar, chosen skin, floating username, walking animation, chat, and real-time block place + break sync
- [ ] Private World blocks uninvited users and allows friends invited via Friend Code
- [ ] Switching apps / reloading on Android preserves cloud world edits, player position, and inventory

## 6. Audit notes and limits

- The ZIP contains the browser client, Worker API, D1 schema/migration, and `WorldRoom` Durable Object.
- WebSocket entry at `/mp` validates the signed session token, loads the user from D1, checks world existence and private-world invitation access, then forwards the authenticated identity to the room.
- API exceptions are logged server-side and return a generic error to clients rather than exposing internal exception text.
- The project has not been live-tested against the user's Cloudflare account or two physical devices as part of this ZIP preparation. Complete the post-deploy checks before treating multiplayer as production-verified.
- `SESSION_SECRET` must be configured as a Cloudflare Worker Secret. Use a random value of at least 32 characters; never put it in source files or the browser HTML.

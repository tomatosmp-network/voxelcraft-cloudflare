-- VoxelCraft 3D — Full D1 Schema (Fresh Setup / Reference)
-- Compatible with existing voxelcraft-db tables (users, worlds, friends, friend_requests)

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  friend_code TEXT NOT NULL UNIQUE,
  password_salt TEXT,
  password_hash TEXT,
  is_guest INTEGER NOT NULL DEFAULT 0,
  skin_id TEXT DEFAULT 'default',
  coins INTEGER NOT NULL DEFAULT 0,
  settings_json TEXT NOT NULL DEFAULT '{}',
  stats_json TEXT NOT NULL DEFAULT '{}',
  unlocked_packs_json TEXT NOT NULL DEFAULT '[]',
  last_seen_at INTEGER NOT NULL DEFAULT 0,
  active_world_id TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS worlds (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT DEFAULT '',
  seed TEXT DEFAULT '1337',
  game_mode TEXT DEFAULT 'survival',
  difficulty TEXT DEFAULT 'normal',
  preset TEXT DEFAULT 'default',
  visibility TEXT DEFAULT 'public',
  max_players INTEGER NOT NULL DEFAULT 16,
  state_json TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS friends (
  user_id TEXT NOT NULL,
  friend_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, friend_id)
);

CREATE TABLE IF NOT EXISTS friend_requests (
  id TEXT PRIMARY KEY,
  from_id TEXT NOT NULL,
  to_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS world_invites (
  world_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  invited_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (world_id, user_id)
);

CREATE TABLE IF NOT EXISTS world_players (
  world_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  state_json TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (world_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_worlds_visibility_updated ON worlds (visibility, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_worlds_owner_updated ON worlds (owner_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_friend_requests_to_status ON friend_requests (to_id, status);
CREATE INDEX IF NOT EXISTS idx_world_invites_user ON world_invites (user_id);

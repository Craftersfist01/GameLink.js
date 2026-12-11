CREATE TABLE IF NOT EXISTS gamelink_authoritative_rooms (
  room_id text PRIMARY KEY,
  version bigint NOT NULL CHECK (version >= 0),
  state jsonb NOT NULL,
  updated_at bigint NOT NULL,
  recent_operations jsonb NOT NULL DEFAULT '[]'::jsonb
);

CREATE TABLE IF NOT EXISTS gamelink_replica_stability (
  game_id text NOT NULL,
  room_id text NOT NULL,
  snapshot jsonb NOT NULL,
  updated_at bigint NOT NULL,
  PRIMARY KEY (game_id, room_id)
);

import { createHash, randomUUID } from "node:crypto";
import { createClient } from "redis";

const CHANNEL = "gamelink:cluster:events";
const ROOM_PREFIX = "gamelink:cluster:room:";
const SERVER_PREFIX = "gamelink:cluster:server:";
const RATE_PREFIX = "gamelink:cluster:rate:";
const ROOM_META_PREFIX = "gamelink:cluster:room-meta:";
const GAME_ROOMS_PREFIX = "gamelink:cluster:game-rooms:";

const JOIN_SCRIPT = `
local room = KEYS[1]
local player = ARGV[1]
local server = ARGV[2]
local maxPlayers = tonumber(ARGV[3])
local serverPrefix = ARGV[4]
local gameId = ARGV[5]
local roomId = ARGV[6]
local discoverable = ARGV[7]
local roomName = ARGV[8]
local inviteOnly = ARGV[9]
local roomSecretHash = ARGV[10]
local inviteExpiresAt = tonumber(ARGV[11]) or 0
local inviteId = ARGV[12] or ''
local oneTime = ARGV[13] or '0'
local clock = redis.call('TIME')
local nowMs = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
local members = redis.call('HGETALL', room)
local peers = {}
for i = 1, #members, 2 do
  local member = members[i]
  local owner = members[i + 1]
  if redis.call('EXISTS', serverPrefix .. owner) == 0 then
    redis.call('HDEL', room, member)
  else
    if member == player then return { -1 } end
    table.insert(peers, member)
  end
end
if #peers >= maxPlayers then return { -2 } end
if redis.call('HLEN', room) == 0 then
  redis.call('DEL', room)
  local storedInviteOnly = redis.call('HGET', KEYS[2], 'inviteOnly') or '0'
  if storedInviteOnly ~= '1' then
    redis.call('DEL', KEYS[2])
    redis.call('SREM', KEYS[3], KEYS[2])
  end
end
local metadataExists = redis.call('EXISTS', KEYS[2]) == 1
if metadataExists then
  local storedInviteOnly = redis.call('HGET', KEYS[2], 'inviteOnly') or '0'
  if storedInviteOnly ~= inviteOnly then return { -3 } end
  if inviteOnly == '1' then
    local storedExpiry = tonumber(redis.call('HGET', KEYS[2], 'inviteExpiresAt') or '0')
    local storedSecret = redis.call('HGET', KEYS[2], 'roomSecretHash') or ''
    if storedExpiry <= nowMs then return { -4 } end
    if storedSecret ~= roomSecretHash or storedExpiry ~= inviteExpiresAt then return { -5 } end
    local storedInviteId = redis.call('HGET', KEYS[2], 'inviteId') or ''
    local storedOneTime = redis.call('HGET', KEYS[2], 'oneTime') or '0'
    local inviteRevoked = redis.call('HGET', KEYS[2], 'inviteRevoked') or '0'
    local inviteConsumed = redis.call('HGET', KEYS[2], 'inviteConsumed') or '0'
    local storedHostPlayerId = redis.call('HGET', KEYS[2], 'hostPlayerId') or ''
    if storedInviteId ~= inviteId or storedOneTime ~= oneTime or inviteRevoked == '1' then return { -7 } end
    if storedOneTime == '1' and inviteConsumed == '1' and player ~= storedHostPlayerId then return { -6 } end
  end
elseif inviteOnly == '1' and inviteExpiresAt <= nowMs then
  return { -4 }
end
if metadataExists and inviteOnly == '1' and oneTime == '1' then
  local storedHostPlayerId = redis.call('HGET', KEYS[2], 'hostPlayerId') or ''
  if player ~= storedHostPlayerId then redis.call('HSET', KEYS[2], 'inviteConsumed', '1') end
end
redis.call('HSET', room, player, server)
redis.call('EXPIRE', room, 120)
if redis.call('EXISTS', KEYS[2]) == 0 then
  redis.call('HSET', KEYS[2], 'gameId', gameId, 'roomId', roomId,
    'discoverable', discoverable, 'maxPlayers', maxPlayers, 'name', roomName,
    'inviteOnly', inviteOnly, 'roomSecretHash', roomSecretHash, 'inviteExpiresAt', inviteExpiresAt,
    'inviteId', inviteId, 'oneTime', oneTime, 'inviteConsumed', '0', 'inviteRevoked', '0',
    'hostPlayerId', player)
  if discoverable == '1' then redis.call('SADD', KEYS[3], KEYS[2]) end
end
if inviteOnly == '1' then
  redis.call('PEXPIREAT', KEYS[2], inviteExpiresAt)
else
  redis.call('EXPIRE', KEYS[2], 120)
end
return peers
`;
const RATE_SCRIPT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
if count > tonumber(ARGV[2]) then return 0 end
return 1
`;

function roomDigest(gameId, roomId) {
  return createHash("sha256").update(JSON.stringify([gameId, roomId])).digest("hex");
}
function roomKey(gameId, roomId) { return ROOM_PREFIX + roomDigest(gameId, roomId); }
function roomMetadataKey(gameId, roomId) { return ROOM_META_PREFIX + roomDigest(gameId, roomId); }
function gameRoomsKey(gameId) { return GAME_ROOMS_PREFIX + createHash("sha256").update(gameId).digest("hex"); }

/**
 * Redis-backed room directory and cross-instance signaling event bus.
 * Membership is leased to a live server heartbeat and stale owners are pruned on join.
 */
export async function createRedisSignalingCluster(url, { serverId = randomUUID(), logger = console } = {}) {
  const publisher = createClient({ url });
  const subscriber = publisher.duplicate();
  publisher.on("error", error => logger.error?.("[GameLink Redis publisher]", error));
  subscriber.on("error", error => logger.error?.("[GameLink Redis subscriber]", error));
  await Promise.all([publisher.connect(), subscriber.connect()]);
  const listeners = new Set();
  const joinedRooms = new Map();
  const serverKey = SERVER_PREFIX + serverId;
  await publisher.set(serverKey, "1", { EX: 60 });

  await subscriber.subscribe(CHANNEL, message => {
    let event;
    try { event = JSON.parse(message); } catch { return; }
    if (!event || event.sourceServerId === serverId) return;
    if (event.kind === "relay" && event.targetServerId !== serverId) return;
    if (event.kind !== "relay" && event.kind !== "presence" && event.kind !== "snapshot" && event.kind !== "key-manifest") return;
    for (const listener of listeners) {
      try { listener(event); } catch (error) { logger.error?.("[GameLink Redis delivery]", error); }
    }
  });

  let closed = false;
  let heartbeatTask = Promise.resolve();
  const heartbeat = setInterval(() => {
    heartbeatTask = heartbeatTask.then(async () => {
      if (closed) return;
      await publisher.set(serverKey, "1", { EX: 60 });
      for (const [key, room] of joinedRooms) {
        await publisher.expire(key, 120);
        if (room.metadataExpiresAt !== undefined) {
          await publisher.pExpireAt(room.metadataKey, room.metadataExpiresAt);
        } else {
          await publisher.expire(room.metadataKey, 120);
        }
      }
    }).catch(error => logger.error?.("[GameLink Redis heartbeat]", error));
  }, 20_000);
  heartbeat.unref?.();

  return {
    serverId,
    async join(context, maxPlayers, metadata = { discoverable: false, inviteOnly: false }) {
      if (closed) throw new Error("Redis signaling cluster is closed.");
      const result = await publisher.eval(JOIN_SCRIPT, {
        keys: [roomKey(context.gameId, context.roomId), roomMetadataKey(context.gameId, context.roomId), gameRoomsKey(context.gameId)],
        arguments: [context.playerId, serverId, String(maxPlayers), SERVER_PREFIX, context.gameId, context.roomId, metadata.discoverable ? "1" : "0", metadata.name ?? "", metadata.inviteOnly ? "1" : "0", metadata.roomSecretHash ?? "", String(metadata.inviteExpiresAt ?? 0), metadata.inviteId ?? "", metadata.oneTime ? "1" : "0"]
      });
      if (Array.isArray(result) && result[0] === -1) throw new Error("Player is already connected to this room.");
      if (Array.isArray(result) && result[0] === -2) throw new Error("Room is full.");
      if (Array.isArray(result) && result[0] === -3) throw new Error("Room invite mode does not match the room's admission policy.");
      if (Array.isArray(result) && result[0] === -4) throw new Error("Room invite has expired.");
      if (Array.isArray(result) && result[0] === -5) throw new Error("Room invite is invalid or expired.");
      if (Array.isArray(result) && result[0] === -6) throw new Error("Room invite has already been used.");
      if (Array.isArray(result) && result[0] === -7) throw new Error("Room invite is invalid or revoked.");
      if (!Array.isArray(result)) throw new Error("Redis returned an invalid room admission result.");
      const key = roomKey(context.gameId, context.roomId);
      const room = joinedRooms.get(key) ?? {
        members: new Set(), metadataKey: roomMetadataKey(context.gameId, context.roomId),
        ...(metadata.inviteOnly && metadata.inviteExpiresAt !== undefined ? { metadataExpiresAt: metadata.inviteExpiresAt } : {})
      };
      room.members.add(context.playerId);
      joinedRooms.set(key, room);
      return result.map(String);
    },
    async revokeInvite(context, inviteId) {
      if (closed) throw new Error("Redis signaling cluster is closed.");
      const result = await publisher.eval(
        "if redis.call('HGET', KEYS[1], 'hostPlayerId') ~= ARGV[1] or redis.call('HGET', KEYS[1], 'inviteId') ~= ARGV[2] then return 0 end redis.call('HSET', KEYS[1], 'inviteRevoked', '1') return 1",
        { keys: [roomMetadataKey(context.gameId, context.roomId)], arguments: [context.playerId, inviteId] }
      );
      return Number(result) === 1;
    },
    async rotateInvite(context, metadata) {
      if (closed) throw new Error("Redis signaling cluster is closed.");
      const result = await publisher.eval(
        "if redis.call('HGET', KEYS[1], 'hostPlayerId') ~= ARGV[1] then return 0 end redis.call('HSET', KEYS[1], 'inviteId', ARGV[2], 'roomSecretHash', ARGV[3], 'inviteExpiresAt', ARGV[4], 'oneTime', ARGV[5], 'inviteConsumed', '0', 'inviteRevoked', '0') return 1",
        { keys: [roomMetadataKey(context.gameId, context.roomId)], arguments: [context.playerId, metadata.inviteId ?? "", metadata.roomSecretHash ?? "", String(metadata.inviteExpiresAt ?? 0), metadata.oneTime ? "1" : "0"] }
      );
      return Number(result) === 1;
    },
    async isMember(context, playerId) {
      if (closed) throw new Error("Redis signaling cluster is closed.");
      const key = roomKey(context.gameId, context.roomId);
      const owner = await publisher.hGet(key, playerId);
      if (!owner) return false;
      if (await publisher.exists(SERVER_PREFIX + owner) === 0) {
        await publisher.hDel(key, playerId);
        return false;
      }
      return true;
    },
    async leave(context) {
      if (closed) return;
      const key = roomKey(context.gameId, context.roomId);
      const metadataKey = roomMetadataKey(context.gameId, context.roomId);
      const indexKey = gameRoomsKey(context.gameId);
      await publisher.eval(`
        redis.call('HDEL', KEYS[1], ARGV[1])
        if redis.call('HLEN', KEYS[1]) == 0 then
          redis.call('DEL', KEYS[1])
          local inviteOnly = redis.call('HGET', KEYS[2], 'inviteOnly') or '0'
          if inviteOnly ~= '1' then
            redis.call('DEL', KEYS[2])
            redis.call('SREM', KEYS[3], KEYS[2])
          end
        end
        return 1
      `, { keys: [key, metadataKey, indexKey], arguments: [context.playerId] });
      const room = joinedRooms.get(key);
      room?.members.delete(context.playerId);
      if (room?.members.size === 0) joinedRooms.delete(key);
    },
    async listRooms(gameId, limit = 50) {
      if (closed) throw new Error("Redis signaling cluster is closed.");
      const indexKey = gameRoomsKey(gameId);
      const metadataKeys = await publisher.sMembers(indexKey);
      const rooms = [];
      for (const metadataKey of metadataKeys) {
        const metadata = await publisher.hGetAll(metadataKey);
        if (!metadata.gameId || !metadata.roomId) {
          await publisher.sRem(indexKey, metadataKey);
          continue;
        }
        const membersKey = roomKey(metadata.gameId, metadata.roomId);
        const members = await publisher.hGetAll(membersKey);
        for (const [playerId, owner] of Object.entries(members)) {
          if (await publisher.exists(SERVER_PREFIX + owner) === 0) await publisher.hDel(membersKey, playerId);
        }
        const playerCount = await publisher.hLen(membersKey);
        if (playerCount === 0) {
          await publisher.del(membersKey, metadataKey);
          await publisher.sRem(indexKey, metadataKey);
          continue;
        }
        if (metadata.gameId !== gameId || metadata.discoverable !== "1") continue;
        rooms.push({
          gameId: metadata.gameId, roomId: metadata.roomId, playerCount,
          maxPlayers: Number(metadata.maxPlayers), ...(metadata.name ? { name: metadata.name } : {})
        });
        if (rooms.length >= limit) break;
      }
      return rooms.sort((a, b) => a.roomId.localeCompare(b.roomId));
    },
    async send(context, targetPlayerId, payload) {
      if (closed) return false;
      const key = roomKey(context.gameId, context.roomId);
      const owner = await publisher.hGet(key, targetPlayerId);
      if (!owner) return false;
      if (await publisher.exists(SERVER_PREFIX + owner) === 0) {
        await publisher.hDel(key, targetPlayerId);
        return false;
      }
      await publisher.publish(CHANNEL, JSON.stringify({
        kind: "relay", sourceServerId: serverId, targetServerId: owner,
        context, targetPlayerId, payload
      }));
      return true;
    },
    async publishPresence(context, event) {
      if (closed) return;
      await publisher.publish(CHANNEL, JSON.stringify({ kind: "presence", sourceServerId: serverId, event, context }));
    },
    async publishSnapshot({ gameId, roomId, snapshot }) {
      if (closed) return;
      await publisher.publish(CHANNEL, JSON.stringify({
        kind: "snapshot", sourceServerId: serverId, gameId, roomId, snapshot
      }));
    },
    async publishKeyManifest({ playerId, envelope }) {
      if (closed) return;
      await publisher.publish(CHANNEL, JSON.stringify({
        kind: "key-manifest", sourceServerId: serverId, playerId, envelope
      }));
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async consumeRateLimit(key, limit, windowMs) {
      if (closed) throw new Error("Redis signaling cluster is closed.");
      const safeKey = createHash("sha256").update(key).digest("hex");
      const allowed = await publisher.eval(RATE_SCRIPT, {
        keys: [RATE_PREFIX + safeKey],
        arguments: [String(windowMs), String(limit)]
      });
      return Number(allowed) === 1;
    },
    async close() {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      await heartbeatTask;
      await publisher.del(serverKey);
      joinedRooms.clear();
      await Promise.all([subscriber.quit(), publisher.quit()]);
      listeners.clear();
    }
  };
}

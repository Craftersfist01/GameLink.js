export { GameLink } from "./GameLink";
export type { GameLinkOptions, GameLinkEvents, GameLinkModuleContext } from "./GameLink";
export {
  detectCapabilities,
  ModuleRegistry,
  ModuleRegistryError
} from "./core/ModuleRegistry";
export type {
  CapabilityOverrides,
  GameLinkModule,
  RuntimeCapabilities,
  RuntimeCapability,
  ModuleRegistryState
} from "./core/ModuleRegistry";
export { Database } from "./database/Database";
export { Collection } from "./database/Collection";
export { MemoryAdapter } from "./database/MemoryAdapter";
export { IndexedDBAdapter } from "./database/IndexedDBAdapter";
export type {
  DatabaseAdapter,
  DatabaseOptions,
  DatabaseKey,
  DatabaseTransaction,
  DatabaseMigration
} from "./database/types";
export {
  assertPlatformAdapter,
  PlatformAdapterError
} from "./core/PlatformAdapter";
export type {
  PlatformAdapter,
  PlatformClockAdapter,
  PlatformRandomAdapter,
  PlatformStorageAdapter,
  PlatformTransportAdapter,
  PlatformTransportConnection,
  PlatformTransportMessage,
  PlatformTransportOptions,
  PlatformDeliveryMode,
  PlatformCryptoAdapter,
  PlatformTimerHandle
} from "./core/PlatformAdapter";
export { EventEmitter } from "./core/EventEmitter";
export { PeerConnection } from "./network/PeerConnection";
export type { PeerConnectionOptions, PeerConnectionEvents } from "./network/PeerConnection";
export {
  GAME_LINK_PROTOCOL,
  GAME_LINK_PROTOCOL_VERSION,
  isMessageEnvelope,
  parseSignal,
  serializeSignal
} from "./network/protocol";
export type { DeliveryMode, MessageEnvelope, SignalDescription } from "./network/protocol";
export { Room } from "./network/Room";
export { ReliableOutbox } from "./network/ReliableOutbox";
export { ReconnectManager } from "./network/ReconnectManager";
export { SelfHealingEngine } from "./network/SelfHealingEngine";
export type {
  SelfHealingOptions,
  SelfHealingMode,
  SelfHealingRisk,
  SelfHealingIncident,
  SelfHealingRepair,
  SelfHealingRepairContext,
  SelfHealingRepairOptions,
  SelfHealingEvents
} from "./network/SelfHealingEngine";
export type { ReconnectManagerOptions, ReconnectManagerEvents, ReconnectContext, ReconnectStatus } from "./network/ReconnectManager";
export type { ReliableOutboxOptions, ReliableOutboxEntry } from "./network/ReliableOutbox";
export type { RoomOptions, RoomEvents, RoomBroadcastResult } from "./network/Room";
export { StateSync } from "./network/StateSync";
export type { StateSyncOptions, StateSyncEvents, SyncOperation, SyncRecord, SyncSnapshot } from "./network/StateSync";
export { GCounter, ORSet, LwwRegister, canonicalJson } from "./network/Crdt";
export { ReplicaStabilityTracker } from "./network/ReplicaStabilityTracker";
export { ReplicaStabilityClient, ReplicaStabilityClientError } from "./network/ReplicaStabilityClient";
export type { ReplicaStabilityClientOptions, ReplicaStabilityClientEvents, ReplicaRegistration } from "./network/ReplicaStabilityClient";
export { Ed25519FrameKeyring } from "./network/Ed25519FrameKeyring";
export { SignedKeyManifestAuthority, SignedKeyManifestVerifier } from "./network/SignedKeyManifest";
export { SignedKeyManifestClient, SignedKeyManifestClientError } from "./network/SignedKeyManifestClient";
export type { SignedKeyManifestClientOptions, SignedKeyManifestSubscribeOptions } from "./network/SignedKeyManifestClient";
export type { SignedKeyManifest, SignedKeyManifestEntry, SignedKeyManifestEnvelope, SignedKeyManifestVerifierState } from "./network/SignedKeyManifest";
export type { ReplicaAckVector, ReplicaStabilityMember, ReplicaStabilitySnapshot, ReplicaStabilityOptions } from "./network/ReplicaStabilityTracker";
export type { LwwRegisterState, GCounterState, ORSetState, ORSetEntry, ORSetRemovedRange, CrdtChangeListener } from "./network/Crdt";
export { MeshCrdtSync } from "./network/MeshCrdtSync";
export type { MeshCrdtSyncOptions, MeshCrdtSyncEvents, MeshCrdtSnapshot, MeshCrdtFrame } from "./network/MeshCrdtSync";

export { PersistentMeshCrdtSync } from "./network/PersistentMeshCrdtSync";

export { ChatService, TeamService, TurnManager, GameTimer, Scoreboard } from "./services/GameServices";
export type {
  ChatMessage,
  ChatServiceOptions,
  ChatServiceEvents,
  Team,
  TeamServiceEvents,
  TurnState,
  TurnManagerEvents,
  GameTimerSnapshot,
  GameTimerEvents,
  ScoreEntry,
  ScoreboardEvents
} from "./services/GameServices";

export { SignalingClient } from "./network/SignalingClient";
export type { SignalingClientOptions, SignalingClientEvents, SignalingJoinResult, SignalingClientSocket } from "./network/SignalingClient";
export { discoverRooms, RoomDiscoveryError } from "./network/RoomDiscovery";
export type { DiscoverRoomsOptions, SignalingRoomSummary } from "./network/RoomDiscovery";
export { SignalingHub } from "./server/SignalingHub";
export type {
  SignalingHubOptions,
  SignalingHubEvents,
  SignalingIdentity,
  SignalingIceServer,
  SignalingSocket,
  SignalingJoinContext,
  SignalingClusterAdapter,
  SignalingClusterDelivery,
  SignalingRoomMetadata
} from "./server/SignalingHub";
export { AuthoritativeRoom } from "./server/AuthoritativeRoom";
export { AuthoritativeClient, AuthoritativeClientError } from "./server/AuthoritativeClient";
export type { AuthoritativeClientOptions, AuthoritativeClientApplyResult } from "./server/AuthoritativeClient";
export type {
  AuthoritativeOperationIdentity,
  AuthoritativeRoomSnapshot,
  AuthoritativeRoomStore,
  AuthoritativeRoomContext,
  AuthoritativeRoomOptions,
  AuthoritativeRoomEvents,
  AuthoritativeApplyResult
} from "./server/AuthoritativeRoom";

export { createBrowserPlatformAdapter } from "./platform/BrowserPlatformAdapter";
export type { BrowserPlatformAdapterOptions } from "./platform/BrowserPlatformAdapter";
export { createWebRTCTransportAdapter } from "./platform/WebRTCTransportAdapter";
export type { WebRTCTransportAdapterOptions, WebRTCTransportConnector } from "./platform/WebRTCTransportAdapter";


export { TransportRoom } from "./network/TransportRoom";
export type { TransportRoomOptions, TransportRoomEvents, TransportRoomBroadcastResult } from "./network/TransportRoom";
export { RoomSession } from "./network/RoomSession";
export type { RoomSessionOptions, RoomSessionEvents, PlayerPresence, PlayerConnectionState, PlayerRole, PlayerProfile } from "./network/RoomSession";
export { Lobby } from "./network/Lobby";
export type { LobbyOptions, LobbyEvents, LobbyPhase, LobbyTeam, LobbySnapshot } from "./network/Lobby";


export {
  PAIRING_INVITE_KIND,
  PAIRING_INVITE_VERSION,
  DEFAULT_PAIRING_INVITE_TTL_MS,
  DEFAULT_PAIRING_INVITE_MAX_BYTES,
  createPairingInvite,
  serializePairingInvite,
  parsePairingInvite,
  createPairingInviteUrl,
  parsePairingInviteUrl
} from "./network/PairingInvite";
export type {
  PairingInvite,
  PairingOfferInvite,
  PairingAnswerInvite,
  CreatePairingInviteOptions,
  ParsePairingInviteOptions
} from "./network/PairingInvite";


export {
  ROOM_INVITE_KIND,
  ROOM_INVITE_VERSION,
  DEFAULT_ROOM_INVITE_TTL_MS,
  MAX_ROOM_INVITE_TTL_MS,
  MAX_ROOM_INVITE_BYTES,
  createRoomInvite,
  serializeRoomInvite,
  createRoomInviteUrl,
  parseRoomInvite,
  parseRoomInviteUrl
} from "./network/RoomInvite";
export type { RoomInvite, CreateRoomInviteOptions, ParseRoomInviteOptions } from "./network/RoomInvite";


export { createSignalingWebRTCTransportAdapter } from "./platform/SignalingWebRTCTransportAdapter";
export type { SignalingWebRTCTransportAdapterOptions, SignalingWebRTCTransportAdapter } from "./platform/SignalingWebRTCTransportAdapter";

export { RoomManager, ManagedRoom } from "./network/RoomManager";
export type { RoomManagerEvents, ManagedRoomEvents, ManagedRoomOptions, JoinRoomOptions } from "./network/RoomManager";

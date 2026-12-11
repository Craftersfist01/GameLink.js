import { afterEach, describe, expect, it, vi } from "vitest";
import { Room } from "../src/network/Room";
import {
  ChatService,
  GameTimer,
  Scoreboard,
  TeamService,
  TurnManager
} from "../src/services/GameServices";

afterEach(() => {
  vi.useRealTimers();
});

describe("ChatService", () => {
  it("stores local messages and receives validated remote messages", () => {
    const room = new Room({ gameId: "game", roomId: "room", localPlayerId: "host" });
    const chat = new ChatService(room);
    const received: string[] = [];
    chat.on("message", ({ message, source }) => received.push(`${source}:${message.text}`));

    const sent = chat.send("Hello");
    expect(sent.playerId).toBe("host");
    expect(chat.messages.map(message => message.text)).toEqual(["Hello"]);

    room.events.emit("message", {
      playerId: "guest",
      message: {
        protocol: "gamelink",
        protocolVersion: 1,
        gameId: "game",
        roomId: "room",
        messageId: "remote-envelope",
        senderId: "guest",
        sequence: 1,
        sentAt: Date.now(),
        type: "__gamelink_chat",
        delivery: "reliable",
        payload: { id: "remote-1", playerId: "guest", text: "Hi", sentAt: Date.now() }
      }
    });

    expect(chat.messages.map(message => message.text)).toEqual(["Hello", "Hi"]);
    expect(received).toEqual(["local:Hello", "remote:Hi"]);
    chat.close();
    room.close();
  });

  it("bounds history, rejects empty/oversized text and releases listeners", () => {
    const room = new Room({ gameId: "game", roomId: "room", localPlayerId: "host" });
    const chat = new ChatService(room, { maxMessages: 2, maxTextLength: 4 });
    expect(() => chat.send(" ")).toThrow("must not be empty");
    expect(() => chat.send("longer")).toThrow("length limit");
    chat.send("one");
    chat.send("two");
    chat.send("tri");
    expect(chat.messages.map(message => message.text)).toEqual(["two", "tri"]);
    chat.close();
    expect(() => chat.send("x")).toThrow("closed");
    room.close();
  });
});

describe("TeamService", () => {
  it("keeps each player in at most one team and returns defensive copies", () => {
    const teams = new TeamService();
    const changes = vi.fn();
    teams.on("change", changes);
    teams.createTeam("red", "Red");
    teams.createTeam("blue", "Blue");
    teams.assignPlayer("p1", "red");
    teams.assignPlayer("p1", "blue");
    expect(changes).toHaveBeenCalled();
    expect(teams.getTeamForPlayer("p1")?.id).toBe("blue");

    const snapshot = teams.getAll();
    snapshot[1]!.playerIds.push("spoof");
    expect(teams.getTeamForPlayer("p1")?.playerIds).toEqual(["p1"]);
    expect(teams.removePlayer("p1")).toBe(true);
    expect(teams.removePlayer("p1")).toBe(false);
    expect(teams.getTeamForPlayer("p1")).toBeUndefined();
    teams.close();
  });
});

describe("TurnManager", () => {
  it("advances turns and rounds in deterministic order", () => {
    const turns = new TurnManager();
    const turnEvent = vi.fn();
    turns.on("turn", turnEvent);
    turns.start(["p1", "p2"]);
    expect(turnEvent).toHaveBeenCalledWith({ playerId: "p1", round: 1 });
    expect(turns.snapshot()).toMatchObject({ currentPlayerId: "p1", round: 1, active: true });
    turns.next();
    expect(turns.snapshot()).toMatchObject({ currentPlayerId: "p2", round: 1 });
    turns.next();
    expect(turns.snapshot()).toMatchObject({ currentPlayerId: "p1", round: 2 });
    turns.removePlayer("p1");
    expect(turns.snapshot()).toMatchObject({ currentPlayerId: "p2", playerIds: ["p2"] });
    turns.stop();
    expect(turns.snapshot().active).toBe(false);
    turns.close();
  });

  it("rejects duplicate players and advancing before start", () => {
    const turns = new TurnManager();
    expect(() => turns.start(["p1", "p1"])).toThrow("unique");
    expect(() => turns.next()).toThrow("not active");
    turns.close();
  });
});

describe("GameTimer", () => {
  it("supports pause, resume and automatic completion", () => {
    vi.useFakeTimers();
    const timer = new GameTimer();
    const finished = vi.fn();
    timer.on("finish", finished);
    timer.start(1000);
    vi.advanceTimersByTime(400);
    timer.pause();
    expect(timer.remainingMs).toBe(600);
    vi.advanceTimersByTime(1000);
    expect(timer.state.status).toBe("paused");
    timer.resume();
    vi.advanceTimersByTime(600);
    expect(timer.state).toMatchObject({ status: "finished", remainingMs: 0 });
    expect(finished).toHaveBeenCalledTimes(1);
    timer.close();
  });

  it("can reset and stop without leaving pending timeouts", () => {
    vi.useFakeTimers();
    const timer = new GameTimer();
    timer.start(500);
    timer.reset();
    expect(timer.state).toMatchObject({ status: "idle", remainingMs: 500 });
    timer.start(500);
    timer.stop();
    vi.advanceTimersByTime(1000);
    expect(timer.state.status).toBe("finished");
    timer.close();
  });
});

describe("Scoreboard", () => {
  it("ranks scores descending and breaks ties by player ID", () => {
    const scores = new Scoreboard();
    const changes = vi.fn();
    scores.on("change", changes);
    scores.set("b", 10);
    expect(changes).toHaveBeenCalled();
    scores.set("a", 10);
    scores.add("c", 15);
    expect(scores.getRanking()).toEqual([
      { playerId: "c", score: 15 },
      { playerId: "a", score: 10 },
      { playerId: "b", score: 10 }
    ]);
    expect(scores.add("a", -3)).toBe(7);
    expect(scores.get("missing")).toBe(0);
    scores.reset();
    expect(scores.getRanking()).toEqual([]);
    scores.close();
  });
});

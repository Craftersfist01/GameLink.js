import { expect, it } from "vitest";
import { LwwRegister } from "../src/network/Crdt";
it("converges concurrent writes and rejects stale updates", () => {
 const a = new LwwRegister<string>("a"), b = new LwwRegister<string>("b");
 a.set("left"); b.set("right");
 const first = a.exportState();
 a.merge(b.exportState()); b.merge(first);
 expect(a.value).toBe("right"); expect(b.value).toBe("right");
 a.set("new"); b.merge(a.exportState());
 expect(b.merge(first)).toBe(false); expect(b.value).toBe("new");
 expect(() => b.merge({clock:-1,actorId:"a",value:"bad"})).toThrow();
});
it("clones values and resolves equal-clock equal-actor conflicts deterministically", () => {
 const a = new LwwRegister<{x:number}>("a"), b = new LwwRegister<{x:number}>("a");
 const value = {x:1}; a.set(value); value.x=9; b.set({x:2});
 const first=a.exportState(); a.merge(b.exportState()); b.merge(first);
 expect(a.value).toEqual({x:2}); expect(b.value).toEqual(a.value);
});

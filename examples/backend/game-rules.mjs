/**
 * Replace this module with your own trusted game rules module.
 * Never authorize client actions solely from fields supplied by that client.
 */
export function createRoomDefinition({ gameId, roomId }) {
  return {
    initialState: { gameId, roomId, score: 0 },
    authorize(playerId, action, state) {
      return typeof playerId === "string"
        && action !== null
        && typeof action === "object"
        && action.type === "add-score"
        && Number.isSafeInteger(action.amount)
        && action.amount > 0
        && action.amount <= 100;
    },
    reduce(state, action) {
      const score = state.score + action.amount;
      if (!Number.isSafeInteger(score)) throw new RangeError("Score is outside the safe integer range.");
      return { ...state, score };
    }
  };
}

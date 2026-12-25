export const SERVER_BURST = 5;
// The server gives one back for each whole second. What comes a little early gets none.
export const SERVER_PACE_MS = 1100;

// The server drops texts, mute changes and channel changes without a word when they come faster
// than this. Like the server, it starts to count the time again when it gives something back.
export class ServerPace {
  #left = SERVER_BURST;
  #since = performance.now();

  get left() {
    return Math.min(SERVER_BURST, this.#left + this.#regained);
  }

  get #regained() {
    return Math.floor((performance.now() - this.#since) / SERVER_PACE_MS);
  }

  spend() {
    const { left } = this;
    if (left === SERVER_BURST || this.#regained > 0) {
      this.#since = performance.now();
    }
    this.#left = Math.max(0, left - 1);
  }
}

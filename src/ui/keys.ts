/**
 * Detects a key pressed twice within `windowMs` (Ctrl-C Ctrl-C to quit).
 * `press` returns true on the second press of a pair.
 */
export class DoublePress {
  private last = 0;
  constructor(readonly windowMs = 1500) {}

  press(now = Date.now()): boolean {
    if (this.last && now - this.last <= this.windowMs) {
      this.last = 0;
      return true;
    }
    this.last = now;
    return false;
  }

  reset(): void {
    this.last = 0;
  }
}

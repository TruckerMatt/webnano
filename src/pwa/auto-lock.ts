/**
 * Auto-lock by deadline. A timer alone is not enough: phones freeze timers while the app is in the
 * background, so the deadline is also checked when the app returns and before the key is used.
 */
export class AutoLock {
  private deadline: number | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly onExpire: () => void,
    private readonly now: () => number = () => Date.now()
  ) {}

  /** Starts the period again. An already expired one stays expired. */
  bump(minutes: number): void {
    if (this.check()) return;
    this.clear();
    const ms = minutes * 60_000;
    this.deadline = this.now() + ms;
    this.timer = setTimeout(() => this.check(), ms);
  }

  /** Locks if the deadline has passed, and says whether it had. */
  check(): boolean {
    if (this.deadline === null) return false;
    const left = this.deadline - this.now();
    if (left > 0) {
      if (this.timer !== null) clearTimeout(this.timer);
      this.timer = setTimeout(() => this.check(), left);
      return false;
    }
    this.clear();
    this.onExpire();
    return true;
  }

  clear(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.deadline = null;
  }
}

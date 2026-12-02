export const defaultDescriptionInterval = 30;

/** Focus, terminal edits and periodic checks share a single deadline. */
export class DescriptionRefresh {
  private seconds = defaultDescriptionInterval;
  private lastRead?: number;
  private timer?: ReturnType<typeof setTimeout>;
  private requested = false;
  private running = false;
  private disposed = false;
  private readonly read: () => Promise<void>;
  private readonly report: (error: unknown) => void;

  constructor(read: () => Promise<void>, report: (error: unknown) => void) {
    this.read = read;
    this.report = report;
  }

  configure(seconds: number) {
    this.seconds =
      Number.isInteger(seconds) && seconds >= 0 && seconds <= 86400
        ? seconds
        : defaultDescriptionInterval;
    this.schedule();
  }

  /** A full SCM refresh already reads the descriptions for this connection. */
  fullRefreshStarted() {
    this.lastRead = Date.now();
    this.requested = false;
    this.schedule();
  }

  request() {
    if (this.lastRead === undefined || this.disposed || this.requested) return;
    this.requested = true;
    this.schedule();
  }

  private schedule() {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (
      this.disposed ||
      this.running ||
      this.lastRead === undefined ||
      (!this.seconds && !this.requested)
    )
      return;
    const nextSeconds = Math.min(
      this.seconds || Infinity,
      this.requested ? defaultDescriptionInterval : Infinity,
    );
    const delay = Math.max(0, this.lastRead + nextSeconds * 1000 - Date.now());
    this.timer = setTimeout(() => void this.check(), delay);
  }

  private async check() {
    this.timer = undefined;
    this.requested = false;
    this.running = true;
    try {
      await this.read();
    } catch (error) {
      this.report(error);
    } finally {
      // Slow reads can wait behind a full SCM scan. Never catch up with a burst.
      this.lastRead = Date.now();
      this.running = false;
      this.schedule();
    }
  }

  dispose() {
    this.disposed = true;
    clearTimeout(this.timer);
  }
}

import { Session } from "./session";
import type { Row } from "./p4";

type Result = string | Row | undefined;
type Read = {
  cwd: string;
  depot: string;
  version: string;
  signal: AbortSignal;
  generation: number;
  epoch: number;
  resolve(value: Result): void;
  reject(error: unknown): void;
};

const byteLimit = 64 * 1024;
const groupLimit = 16;

// A tagged print carries both the file's metadata and chunks of its contents.
// Leave encoded, oversized, or incomplete results to the ordinary revision reader.
function collect(rows: Row[], shelf: boolean, metadataOnly: boolean) {
  const results = new Map<string, Result>();
  let file: Row | undefined,
    chunks: string[] = [];
  function finish() {
    if (!file) return;
    const key = file.depotFile + (shelf ? "@=" + file.change : "#" + file.rev);
    if (!file.type || !file.action) return;
    results.set(key, file);
    if (/delete|purge/.test(file.action)) {
      results.set(key, "");
      return;
    }
    if (
      metadataOnly ||
      !/^text(?:\+[^k]*)?$/.test(file.type) ||
      !/^\d+$/.test(file.fileSize) ||
      file.dataSize !== file.fileSize ||
      Number(file.fileSize) > byteLimit
    )
      return;
    const text = chunks.join("");
    if (
      !text.includes("\uFFFD") &&
      Buffer.byteLength(text) === Number(file.fileSize)
    )
      results.set(key, text);
  }
  for (const row of rows) {
    if (row.severity !== undefined) return;
    if (row.depotFile) {
      finish();
      file = row;
      chunks = [];
    } else if (file && typeof row.data === "string") chunks.push(row.data);
    else return;
  }
  finish();
  return results;
}

export class RevisionReads {
  private groups = new Map<string, Read[]>();
  private active = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private shelfEpoch = 0;
  private lifetime = new AbortController();
  constructor(private readonly session: Session) {}

  get signal() {
    return this.lifetime.signal;
  }
  refresh() {
    this.shelfEpoch++;
  }
  stamp(version: string) {
    return version.startsWith("@=") ? this.shelfEpoch : -1;
  }
  dispose() {
    this.lifetime.abort();
    clearTimeout(this.timer);
    for (const group of this.groups.values())
      for (const read of group)
        read.reject(new Error("The revision view was closed."));
    this.groups.clear();
  }

  read(
    cwd: string,
    depot: string,
    version: string,
    signal: AbortSignal,
  ): Promise<Result> {
    signal.throwIfAborted();
    this.lifetime.signal.throwIfAborted();
    const generation = this.session.generation;
    const epoch = this.stamp(version);
    // A #revision and a shelf can have the same depot and base revision.
    const key = JSON.stringify([cwd, generation, epoch]);
    return new Promise((resolve, reject) => {
      const group = this.groups.get(key) ?? [];
      const onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
      group.push({
        cwd,
        depot,
        version,
        signal,
        generation,
        epoch,
        resolve(value) {
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        reject(error) {
          signal.removeEventListener("abort", onAbort);
          reject(error);
        },
      });
      this.groups.set(key, group);
      if (!this.timer)
        this.timer = setTimeout(() => {
          this.timer = undefined;
          this.drain();
        }, 4);
    });
  }

  private drain() {
    while (this.active < 2 && this.groups.size) {
      const [key, pending] = this.groups.entries().next().value!;
      const group = pending.splice(0, groupLimit);
      if (!pending.length) this.groups.delete(key);
      this.active++;
      void this.fetch(group).finally(() => {
        this.active--;
        this.drain();
      });
    }
  }

  private async fetch(group: Read[]) {
    const { cwd, epoch, generation } = group[0];
    const cancel = new AbortController();
    const onCancel = () => {
      if (group.every((read) => read.signal.aborted)) cancel.abort();
    };
    for (const read of group) read.signal.addEventListener("abort", onCancel);
    onCancel();
    let result: Map<string, Result> | undefined;
    const current = () =>
      !this.lifetime.signal.aborted &&
      this.session.generation === generation &&
      (epoch < 0 || epoch === this.shelfEpoch);
    try {
      if (current() && !cancel.signal.aborted) {
        const specs = new Set(
          group
            .filter((r) => !r.signal.aborted)
            .map((r) => r.depot + r.version),
        );
        // Keep the native Windows client's line-ending conversion on its normal stdout path.
        const metadataOnly = process.platform === "win32";
        const command = metadataOnly
          ? ["files"]
          : ["print", "--size", String(byteLimit)];
        const rows = await this.session.query(cwd, ["-x", "-", ...command], {
          input: [...specs].join("\n") + "\n",
          includeWarnings: true,
          signal: AbortSignal.any([cancel.signal, this.lifetime.signal]),
        });
        result = collect(rows, epoch >= 0, metadataOnly);
      }
    } catch {
      // An unsupported option or an error for one member must not hide other revisions.
    } finally {
      for (const read of group) {
        read.signal.removeEventListener("abort", onCancel);
        if (read.signal.aborted) read.reject(read.signal.reason);
        else if (!current())
          read.reject(
            new Error(
              "The revision changed. Reopen it to read the current contents.",
            ),
          );
        else read.resolve(result?.get(read.depot + read.version));
      }
    }
  }
}

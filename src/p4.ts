import { execFile } from "node:child_process";

export type Row = Record<string, string>;
export type RunOptions = {
  input?: string;
  signal?: AbortSignal;
  timeout?: number;
  rejectEmptyDiagnostic?: boolean;
};
export type QueryOptions = RunOptions & { includeWarnings?: boolean };

export function run(
  executable: string,
  cwd: string,
  args: string[],
  options: RunOptions = {},
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      executable,
      args,
      {
        cwd,
        // The P4 client consults PWD when locating a directory-specific P4CONFIG.
        env: { ...process.env, PWD: cwd },
        encoding: "utf8",
        windowsHide: true,
        maxBuffer: 24 * 1024 * 1024,
        timeout: options.timeout ?? 90000,
        signal: options.signal,
      },
      (error, stdout, stderr) => {
        if (error) {
          const records = stdout
            .trim()
            .split("\n")
            .flatMap((line) => {
              try {
                return [JSON.parse(line)];
              } catch {
                return [];
              }
            });
          const messages = records.filter((row) => Number(row.severity) >= 2);
          // An empty result is a normal response for opened, fstat, dirs and files.
          if (
            !stderr.trim() &&
            messages.length &&
            messages.every(
              (row) => Number(row.generic) === 17 && Number(row.severity) <= 2,
            )
          ) {
            return resolve(stdout);
          }
          return reject(
            new Error(
              (
                stderr.trim() ||
                messages
                  .map((row) => row.data)
                  .join("\n")
                  .trim() ||
                error.message
              ).slice(0, 3000),
            ),
          );
        }
        // A single-file print can report denied access on stderr and exit successfully.
        if (options.rejectEmptyDiagnostic && !stdout && stderr.trim())
          return reject(new Error(stderr.trim().slice(0, 3000)));
        resolve(stdout);
      },
    );
    child.stdin?.on("error", () => {
      /* execFile reports the process exit. */
    });
    child.stdin?.end(options.input);
  });
}

export async function tagged(
  exe: string,
  cwd: string,
  args: string[],
  options?: QueryOptions,
): Promise<Row[]> {
  const text = await run(exe, cwd, ["-ztag", "-Mj", ...args], options);
  const rows: Row[] = text
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const error = rows.find(
    (row) =>
      Number(row.severity) >= 3 ||
      (Number(row.severity) === 2 && Number(row.generic) !== 17),
  );
  if (error) throw new Error(String(error.data).trim());
  return rows.filter(
    (row) =>
      row.severity === undefined ||
      (options?.includeWarnings && Number(row.severity) === 2),
  );
}

export function localSpec(path: string): string {
  return path
    .replace(
      /[%@#*]/g,
      (char) => "%" + char.charCodeAt(0).toString(16).toUpperCase(),
    )
    .replace(/\.\.\./g, "%2E%2E%2E");
}

export function indexed(row: Row, key: string, fields: string[]): Row[] {
  const rows: Row[] = [];
  for (let i = 0; row[key + i] !== undefined; i++) {
    rows.push(
      Object.fromEntries(fields.map((field) => [field, row[field + i] ?? ""])),
    );
  }
  return rows;
}

export function revisionPair(file: Row, shelved: boolean, change: string) {
  const add = /^(add|branch|move\/add|import)$/.test(file.action);
  const del = /^(delete|move\/delete|purge)$/.test(file.action);
  const revision = Number(file.rev);
  if (!Number.isInteger(revision) || revision < 0)
    throw new Error("Missing file revision.");
  const base = shelved ? revision : revision - 1;
  return {
    before: add || base <= 0 ? "" : "#" + base,
    after: del ? "" : shelved ? "@=" + change : "#" + revision,
  };
}

export function changeForm(
  original: string,
  description: string,
  emptyFiles = false,
): string {
  if (!description.trim()) throw new Error("Enter a changelist description.");
  const block = description
    .trim()
    .split(/\r?\n/)
    .map((line) => "\t" + line)
    .join("\n");
  let form = original.replace(
    /^Description:[^\n]*(?:\n(?:[ \t][^\n]*|(?=\n)))*$/m,
    () => "Description:\n" + block + "\n",
  );
  if (emptyFiles)
    form = form.replace(/^Files:[^\n]*(?:\n[ \t][^\n]*)*/m, "Files:");
  return form;
}

export const revisionFields = [
  "rev",
  "change",
  "time",
  "user",
  "client",
  "action",
  "desc",
  "type",
];
export const fileFields = ["depotFile", "rev", "action", "type", "fileSize"];

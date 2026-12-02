import * as path from "node:path";
import * as v from "vscode";
import type { Actions } from "./actions";
import type { Row } from "./p4";
import type { Session } from "./session";

export interface ReviewedIntegration {
  cwd: string;
  generation: number;
  branch: string;
  reverse: boolean;
  source: string;
  target: string;
  clientFile: string;
  startFromRev: string;
  endFromRev: string;
  workRev: string;
  action: string;
}

const revision = /^[1-9]\d*$/;
const stale =
  "This integration preview changed. Refresh the branch mapping and review the file again.";
const stagingTargets = new Set<string>();

function singleDepotFile(file: string) {
  return (
    /^\/\/[^/]+\/.+/.test(file) &&
    !file.endsWith("/") &&
    !/[@#*\\\x00-\x1f]|\.\.\.|\/\.{1,2}(?:\/|$)|%(?!23|25|40|2a|2e)/i.test(file)
  );
}

export function reviewedIntegration(
  cwd: string,
  generation: number,
  branch: string,
  reverse: boolean,
  row: Row,
): ReviewedIntegration | undefined {
  if (
    !row.fromFile ||
    !row.depotFile ||
    !row.clientFile ||
    !singleDepotFile(row.fromFile) ||
    !singleDepotFile(row.depotFile) ||
    !path.isAbsolute(row.clientFile) ||
    !["branch", "integrate", "delete"].includes(row.action) ||
    !revision.test(row.endFromRev) ||
    !revision.test(row.workRev) ||
    !(row.startFromRev === "none" || revision.test(row.startFromRev))
  )
    return;
  return {
    cwd,
    generation,
    branch,
    reverse,
    source: row.fromFile,
    target: row.depotFile,
    clientFile: row.clientFile,
    startFromRev: row.startFromRev,
    endFromRev: row.endFromRev,
    workRev: row.workRev,
    action: row.action,
  };
}

function currentSession(s: Session, file: ReviewedIntegration) {
  if (file.cwd !== s.cwd || file.generation !== s.generation)
    throw new Error(stale);
}

function checkEditor(file: ReviewedIntegration) {
  const target = v.Uri.file(file.clientFile).toString();
  if (
    v.workspace.textDocuments.some(
      (doc) => doc.isDirty && doc.uri.toString() === target,
    )
  )
    throw new Error(
      "Save or discard unsaved changes to the target file before staging.",
    );
}

function samePreview(rows: Row[], file: ReviewedIntegration) {
  const [row] = rows;
  return (
    rows.length === 1 &&
    row.fromFile === file.source &&
    row.depotFile === file.target &&
    row.startFromRev === file.startFromRev &&
    row.endFromRev === file.endFromRev &&
    row.workRev === file.workRev &&
    row.action === file.action &&
    row.clientFile === file.clientFile
  );
}

export async function stageIntegration(
  s: Session,
  actions: Actions,
  file: ReviewedIntegration,
) {
  currentSession(s, file);
  if (
    !file.branch ||
    file.branch.startsWith("-") ||
    /[\x00-\x1f]/.test(file.branch) ||
    typeof file.reverse !== "boolean" ||
    !singleDepotFile(file.source) ||
    !singleDepotFile(file.target) ||
    !revision.test(file.endFromRev)
  )
    throw new Error(stale);
  checkEditor(file);
  const { cwd, source, target } = file;
  const cl = await actions.pickChange(
    cwd,
    false,
    "Stage integration into a pending changelist",
  );
  if (!cl) return;
  if (!revision.test(cl))
    throw new Error("Select a numbered pending changelist.");

  const first =
    file.startFromRev === "none" ? 1 : Number(file.startFromRev) + 1;
  const range =
    first === Number(file.endFromRev)
      ? "#" + first
      : "#" + first + ",#" + file.endFromRev;
  const confirmed = await s.pages.pick(
    [
      {
        label: file.action + " " + target,
        description: "From " + source + range,
        detail:
          "Changelist #" +
          cl +
          " · " +
          file.branch +
          (file.reverse ? " (reverse)" : ""),
      },
    ],
    { title: "Stage this integration?", actionLabel: "Stage file" },
  );
  if (!confirmed) return;

  if (stagingTargets.has(file.clientFile))
    throw new Error("This file is already being staged.");
  stagingTargets.add(file.clientFile);
  try {
    await stageReviewedFile(s, actions, file, cl, first);
  } finally {
    stagingTargets.delete(file.clientFile);
  }
}

async function stageReviewedFile(
  s: Session,
  actions: Actions,
  file: ReviewedIntegration,
  cl: string,
  first: number,
) {
  currentSession(s, file);
  const { cwd, source, target } = file;
  const pinnedTarget = target + "#" + file.endFromRev;
  const pair = [source + "#" + first + ",#" + file.endFromRev, target];
  const [[info], [change], opened, mapped, exact] = await Promise.all([
    s.query(cwd, ["info"]),
    s.query(cwd, ["change", "-o", cl]),
    s.query(cwd, ["opened", "-C", s.info.clientName, target]),
    s.query(cwd, [
      "integrate",
      "-n",
      "-b",
      file.branch,
      ...(file.reverse ? ["-r"] : []),
      pinnedTarget,
    ]),
    s.query(cwd, ["integrate", "-n", ...pair]),
  ]);
  currentSession(s, file);
  if (
    !info ||
    ["serverAddress", "clientName", "clientRoot", "userName"].some(
      (k) => info[k] !== s.info[k],
    )
  )
    throw new Error(
      "The Perforce connection changed. Reconnect and review the integration again.",
    );
  if (
    change?.Status !== "pending" ||
    change.Change !== cl ||
    change.Client !== info.clientName ||
    change.User !== info.userName
  )
    throw new Error(
      "The selected changelist is no longer pending in this workspace.",
    );
  if (opened.some((row) => row.depotFile === target))
    throw new Error("The target is already open in this workspace.");
  if (!samePreview(mapped, file) || !samePreview(exact, file))
    throw new Error(stale);
  // Reconcile -f treats the local path literally, including #, @, % and *.
  const offline = await s.query(cwd, [
    "reconcile",
    "-n",
    "-I",
    "-f",
    "-a",
    "-e",
    "-d",
    file.clientFile,
  ]);
  if (offline.some((row) => row.depotFile === target && row.action))
    throw new Error(
      "Reconcile local changes to the target file before staging.",
    );
  currentSession(s, file);
  checkEditor(file);
  try {
    // An exact pair and revision range keep this operation pinned if another user updates the mapping or source.
    await actions.perform(
      cwd,
      ["integrate", "-c", cl, ...pair],
      "Stage integration into #" + cl,
    );
    const staged = await s.query(cwd, ["opened", "-c", cl, target]);
    if (!staged.some((row) => row.depotFile === target && row.change === cl))
      throw new Error(
        "Perforce did not open the reviewed target in #" +
          cl +
          ". Refresh the preview.",
      );
  } catch (error) {
    s.changed.fire();
    throw error;
  }
}

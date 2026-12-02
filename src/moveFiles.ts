import * as v from "vscode";
import type { Actions } from "./actions";
import type { Row } from "./p4";
import type { Session } from "./session";

type Source = {
  connectionId: number;
  change: string;
  action: string;
  depotFile: string;
};
export type OpenedResource = v.SourceControlResourceState & {
  p4Source: Source;
};

const moving = new Set<string>();
const stale =
  "The selected files changed. Refresh Source Control and select them again.";
const label = (change: string) =>
  change === "default" ? "Default changelist" : "#" + change;

function literal(depot: string) {
  if (
    typeof depot !== "string" ||
    !depot.startsWith("//") ||
    /[\r\n\0@#*]|\.\.\.|%(?![\da-f]{2})/i.test(depot)
  )
    throw new Error("Select an exact depot file path.");
  return depot;
}

async function opened(s: Session, cwd: string, depots: Iterable<string>) {
  const input = Array.from(depots, literal).join("\n") + "\n";
  const rows = await s.query(
    cwd,
    [
      "-x",
      "-",
      "fstat",
      "-Ro",
      "-T",
      "depotFile,clientFile,isMapped,change,action,actionOwner,movedFile",
    ],
    { input },
  );
  return new Map(rows.map((r) => [r.depotFile, r]));
}

function sameOpen(before: Row, after: Row | undefined, change = before.change) {
  return (
    after?.change === change &&
    before.action === after.action &&
    before.actionOwner === after.actionOwner &&
    before.movedFile === after.movedFile &&
    before.clientFile === after.clientFile &&
    after.isMapped !== undefined
  );
}

const identityFields = [
  "serverID",
  "serverAddress",
  "serverRoot",
  "clientName",
  "clientRoot",
  "clientStream",
  "userName",
];

export async function moveFiles(
  s: Session,
  actions: Actions,
  states: readonly v.SourceControlResourceState[],
) {
  const { cwd, generation, info } = s;
  if (!cwd || !states.length)
    throw new Error("Select opened files in Perforce Source Control.");
  const selected = new Map<string, { source: Source; uri: v.Uri }>();
  for (const state of states) {
    const source = (state as Partial<OpenedResource> | undefined)?.p4Source;
    if (
      !source ||
      state.resourceUri.scheme !== "file" ||
      !["p4Opened", "p4Deleted"].includes(state.contextValue ?? "")
    )
      throw new Error("Select only opened files in Perforce Source Control.");
    if (
      !Number.isSafeInteger(source.connectionId) ||
      source.connectionId !== s.connectionId
    )
      throw new Error(stale);
    const depot = literal(source.depotFile);
    const prior = selected.get(depot);
    if (
      prior &&
      (prior.source.change !== source.change ||
        prior.source.action !== source.action ||
        prior.uri.toString() !== state.resourceUri.toString())
    )
      throw new Error(stale);
    selected.set(depot, { source, uri: state.resourceUri });
  }
  async function checkConnection() {
    const [current] = await s.query(cwd, ["info"]);
    if (
      s.generation !== generation ||
      !current ||
      identityFields.some((key) => current[key] !== info[key])
    )
      throw new Error(
        "The Perforce connection changed. Reopen the move from Source Control.",
      );
  }
  await checkConnection();
  const rows = await opened(s, cwd, selected.keys());
  const partners = new Set<string>();
  for (const [depot, { source, uri }] of selected) {
    const row = rows.get(depot);
    if (
      !row ||
      row.action !== source.action ||
      row.change !== source.change ||
      row.actionOwner !== info.userName ||
      row.isMapped === undefined ||
      !row.clientFile ||
      v.Uri.file(row.clientFile).toString() !== uri.toString()
    )
      throw new Error(stale);
    if (row.action.startsWith("move/")) {
      if (!row.movedFile)
        throw new Error(
          "Perforce did not identify the other side of the rename: " + depot,
        );
      if (!rows.has(row.movedFile)) partners.add(literal(row.movedFile));
    }
  }
  if (partners.size)
    for (const [depot, row] of await opened(s, cwd, partners))
      rows.set(depot, row);

  const groups: Row[][] = [];
  const grouped = new Set<string>();
  for (const depot of selected.keys()) {
    if (grouped.has(depot)) continue;
    const row = rows.get(depot)!;
    if (row.action === "move/delete" || row.action === "move/add") {
      const partner = rows.get(row.movedFile);
      if (
        !partner ||
        partner.action !==
          (row.action === "move/delete" ? "move/add" : "move/delete") ||
        partner.movedFile !== depot ||
        partner.change !== row.change ||
        partner.actionOwner !== info.userName ||
        partner.isMapped === undefined ||
        !partner.clientFile
      )
        throw new Error(
          "Both sides of this rename must be open in the same changelist: " +
            depot,
        );
      groups.push(
        row.action === "move/delete" ? [row, partner] : [partner, row],
      );
      grouped.add(partner.depotFile);
    } else groups.push([row]);
    grouped.add(depot);
  }

  const target = await actions.pickChange(
    cwd,
    true,
    "Move files to changelist",
  );
  if (!target) return;
  if (target !== "default" && !/^[1-9]\d*$/.test(target))
    throw new Error("Choose a pending changelist.");
  const choices = groups
    .filter(([row]) => row.change !== target)
    .map((files) => {
      const from = label(files[0].change);
      const paired = files.find((f) => !selected.has(f.depotFile));
      return {
        label: files.map((f) => f.depotFile).join(" → "),
        description: [
          files.length === 2 ? "Rename" : files[0].action,
          from + " → " + label(target),
          paired ? "Includes paired " + paired.action : "",
        ]
          .filter(Boolean)
          .join(" · "),
        picked: true,
        files,
      };
    });
  if (!choices.length) {
    void v.window.showInformationMessage(
      "The selected files are already in " + label(target) + ".",
    );
    return;
  }
  const unchanged = groups.length - choices.length;
  const review = await s.pages.pick(choices, {
    title: "Review move to " + label(target),
    canPickMany: true,
    actionLabel: "Move files",
    prompt:
      "Only the pending changelist changes. Working files and shelves stay in place." +
      (unchanged ? " Entries already in the destination are omitted." : ""),
  });
  if (!review?.length) return;
  const files = review.flatMap((choice) => choice.files);
  const depots = files.map((f) => f.depotFile);
  if (depots.some((depot) => moving.has(depot)))
    throw new Error(
      "Another move is updating a selected file. Check Source Control and try again.",
    );
  depots.forEach((depot) => moving.add(depot));
  let writing = false;
  try {
    await checkConnection();
    if (target !== "default") {
      const [form] = await s.query(cwd, ["describe", "-s", "-m", "1", target]);
      if (
        form?.change !== target ||
        form.status !== "pending" ||
        form.user !== info.userName ||
        form.client !== info.clientName
      )
        throw new Error(
          "The destination must be a pending changelist owned by you in this workspace.",
        );
    }
    const current = await opened(s, cwd, depots);
    if (
      s.generation !== generation ||
      files.some((f) => !sameOpen(f, current.get(f.depotFile)))
    )
      throw new Error(stale);

    writing = true;
    await s.query(cwd, ["-x", "-", "reopen", "-c", target], {
      input: depots.join("\n") + "\n",
    });
    const after = await opened(s, cwd, depots);
    const count = files.filter((f) =>
      sameOpen(f, after.get(f.depotFile), target),
    ).length;
    if (count !== files.length)
      throw new Error(
        "Verified " +
          count +
          " of " +
          files.length +
          " files in " +
          label(target) +
          ".",
      );
    void v.window.setStatusBarMessage(
      "$(check) Moved " +
        count +
        (count === 1 ? " file to " : " files to ") +
        label(target),
      5000,
    );
  } catch (e) {
    if (!writing) throw e;
    throw new Error(
      "Check Source Control before retrying the move. " +
        (e instanceof Error ? e.message : String(e)),
    );
  } finally {
    depots.forEach((depot) => moving.delete(depot));
    // P4 may move some files before reporting an error on another file.
    if (writing) s.changed.fire();
  }
}

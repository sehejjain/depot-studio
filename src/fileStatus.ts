import type { Row } from "./p4";

const edited = { badge: "M", label: "Opened for edit", color: "modified" };
const added = { badge: "A", label: "Opened for add", color: "added" };
const deleted = { badge: "D", label: "Opened for delete", color: "deleted" };
const moved = { badge: "R", label: "Move destination", color: "renamed" };
const actions: Record<string, typeof edited> = {
  edit: edited,
  add: added,
  delete: deleted,
  "move/add": moved,
  "move/delete": { ...deleted, label: "Move source" },
  branch: { ...added, label: "Branched file" },
  integrate: { ...edited, badge: "I", label: "Opened for integration" },
};
export function fileAction(action: string) {
  return Object.hasOwn(actions, action) ? actions[action] : undefined;
}

export function syncLabel(file: Row) {
  const have = Number(file.haveRev) || 0,
    head = Number(file.headRev) || 0;
  if (!head) return file.action ? "Pending add" : undefined;
  const deleted = /delete|purge/.test(file.headAction);
  if (deleted && !have) return "Deleted at #" + head;
  if (!have) return "Not synced · head #" + head;
  if (have === head) return "Synced #" + have;
  return "#" + have + " → " + (deleted ? "deleted #" : "#") + head;
}

export function syncSummary(rows: Row[], limited: boolean) {
  const count = (action: string) =>
    rows.filter((r) => r.action === action).length;
  const added = count("added"),
    removed = count("deleted"),
    updated = rows.length - added - removed;
  const parts = [
    [added, "to add"],
    [updated, "to update"],
    [removed, "to remove"],
  ]
    .filter(([n]) => n)
    .map(([n, label]) => n + " " + label);
  return (
    (limited ? "First " + rows.length + " files · " : "") + parts.join(" · ")
  );
}

export function syncTarget(file: Row) {
  if (!file.depotFile || !/^[1-9]\d*$/.test(file.rev))
    throw new Error(
      "P4 returned an incomplete sync preview. Refresh and try again.",
    );
  // A deletion reports the old have revision, which would restore the file if requested.
  return (
    file.depotFile + (file.action === "deleted" ? "#none" : "#" + file.rev)
  );
}

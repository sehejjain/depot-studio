const { test } = require("node:test");
const assert = require("node:assert/strict");
const { descriptions } = require("./changes.cjs");
const {
  localSpec,
  indexed,
  revisionPair,
  changeForm,
} = require("../src/p4.ts");

test("escapes literal Perforce filename wildcards once", () => {
  assert.equal(localSpec("folder/10%@#*.txt"), "folder/10%25%40%23%2A.txt");
  assert.equal(localSpec("x/a...b"), "x/a%2E%2E%2Eb");
});
test("decodes indexed fields in numeric order", () => {
  assert.deepEqual(
    indexed({ rev0: "2", rev1: "1", change0: "1837462" }, "rev", [
      "rev",
      "change",
    ]),
    [
      { rev: "2", change: "1837462" },
      { rev: "1", change: "" },
    ],
  );
});
test("submitted and shelf diffs use the correct bases", () => {
  const change = "1837469";
  assert.deepEqual(revisionPair({ rev: "3", action: "edit" }, false, change), {
    before: "#2",
    after: "#3",
  });
  assert.deepEqual(revisionPair({ rev: "3", action: "edit" }, true, change), {
    before: "#3",
    after: "@=1837469",
  });
  assert.deepEqual(
    revisionPair({ rev: "1", action: "move/add" }, true, change),
    {
      before: "",
      after: "@=1837469",
    },
  );
  assert.deepEqual(
    revisionPair({ rev: "3", action: "move/delete" }, false, change),
    { before: "#2", after: "" },
  );
});
test("creates an empty changelist without moving opened default files", () => {
  const spec =
    "Change: new\n\nDescription:\n\t<enter description here>\n\nJobs:\n\tJOB-42\n\nFiles:\n\t//depot/file# edit\n";
  const description = descriptions.draft
    .replace("Clarify the default", () => "Fix $& syntax")
    .replace("Describe", "Details:");
  const result = changeForm(spec, description, true);
  assert.ok(
    result.includes("Description:\n\t" + description.replaceAll("\n", "\n\t")),
  );
  assert.match(result, /\nJobs:\n\tJOB-42/);
  assert.doesNotMatch(result, /depot\/file|enter description/);
});

const { lineMap } = require("../src/lineMap.ts");
test("line annotations follow insertions, replacements, deletions and unsaved edits", () => {
  assert.deepEqual(
    Array.from(
      lineMap(["A", "B", "C", "D"], ["x", "A", "new", "C", "D", "end"]),
    ),
    [undefined, 0, undefined, 2, 3, undefined],
  );
  assert.deepEqual(Array.from(lineMap(["a", "b", "a"], ["a", "a"])), [0, 2]);
  const old = Array.from({ length: 1200 }, (_, i) => String(i));
  const changed = ["start", ...old.slice(2, 1198), "end"];
  assert.equal(lineMap(old, changed)[1], 2);
});

const {
  fileAction,
  syncLabel,
  syncSummary,
  syncTarget,
} = require("../src/fileStatus.ts");

test("maps opened actions and have/head revisions to native file states", () => {
  assert.equal(fileAction("move/add").badge, "R");
  assert.equal(fileAction("constructor"), undefined);
  assert.equal(syncLabel({ action: "add" }), "Pending add");
  assert.equal(syncLabel({}), undefined);
  assert.equal(syncLabel({ haveRev: "2", headRev: "3" }), "#2 → #3");
  assert.equal(syncLabel({ headRev: "3" }), "Not synced · head #3");
  assert.equal(
    syncLabel({ headRev: "3", headAction: "delete" }),
    "Deleted at #3",
  );
  assert.equal(
    syncLabel({ haveRev: "1", headRev: "3", headAction: "move/delete" }),
    "#1 → deleted #3",
  );
});

test("syncs the reviewed revision and removes files marked deleted by sync -n", () => {
  const rows = ["added", "updated", "deleted"].map((action) => ({
    action,
    rev: "2",
    depotFile: "//depot/file",
  }));
  assert.equal(syncTarget(rows[1]), "//depot/file#2");
  assert.equal(syncTarget(rows[2]), "//depot/file#none");
  assert.throws(() => syncTarget({ depotFile: "//depot/file" }), /incomplete/);
  assert.equal(
    syncSummary(rows, false),
    "1 to add · 1 to update · 1 to remove",
  );
  assert.match(syncSummary(rows, true), /First 3 files/);
});

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const v = require("vscode");
const { descriptions } = require("./changes.cjs");

exports.testLineContext = async function (api, cwd) {
  const s = api.session,
    history = api.history;
  const file = path.join(cwd, "line-context-test.txt"),
    depot = "//depot/line-context-test.txt";
  const raw = (args) => s.raw(cwd, args);
  const lines = Array.from(
    { length: 130 },
    (_, i) => "private source line " + i,
  );
  fs.writeFileSync(file, lines.join("\n") + "\n");
  await raw(["add", file]);
  await raw(["submit", "-d", descriptions.first, file]);
  const first = (await s.query(cwd, ["files", depot]))[0].change;
  await raw(["edit", file]);
  lines[1] = "updated private source line";
  fs.writeFileSync(file, lines.join("\n") + "\n");
  await raw(["submit", "-d", descriptions.second, file]);
  const second = (await s.query(cwd, ["files", depot]))[0].change;
  await raw(["edit", file]);
  const doc = await v.workspace.openTextDocument(v.Uri.file(file));
  const editor = await v.window.showTextDocument(doc);
  const insert = async (i, text) => {
    const edit = new v.WorkspaceEdit();
    edit.insert(doc.uri, new v.Position(i, 0), text);
    assert.ok(await v.workspace.applyEdit(edit));
  };
  try {
    await insert(1, "unsaved private source\n");
    const selection = new v.Selection(3, 0, 0, 0);
    editor.selection = selection;
    const actual = await history.lineContext(editor);
    assert.ok(editor.selection.isEqual(selection));
    assert.deepEqual(
      history.originItems(),
      [],
      "Pinning does not enable annotations",
    );
    assert.deepEqual(actual, {
      kind: "lineOrigins",
      view: "working",
      depotFile: depot,
      snapshotRevision: 2,
      snapshotChange: second,
      selectedLines: 3,
      includedLines: 3,
      truncated: false,
      origins: [
        { firstLine: 1, lastLine: 1, origin: "submitted", change: first },
        { firstLine: 2, lastLine: 2, origin: "workingCopy" },
        { firstLine: 3, lastLine: 3, origin: "submitted", change: second },
      ],
    });
    editor.selection = new v.Selection(0, 0, doc.lineCount - 1, 0);
    const capped = await history.lineContext(editor);
    assert.equal(capped.selectedLines, 131);
    assert.equal(capped.includedLines, 100);
    assert.equal(capped.origins.at(-1).lastLine, 100);
    assert.equal(capped.truncated, true);
    editor.selections = [
      new v.Selection(0, 0, 0, 0),
      new v.Selection(3, 0, 3, 0),
    ];
    const cursors = await history.lineContext(editor);
    assert.deepEqual(
      cursors.origins.map((o) => [o.firstLine, o.lastLine]),
      [
        [1, 1],
        [4, 4],
      ],
    );
    const query = s.query.bind(s);
    s.query = async (dir, args, options) => {
      if (args[0] === "annotate") await insert(0, "changed during capture\n");
      return query(dir, args, options);
    };
    try {
      await assert.rejects(history.lineContext(editor), /file changed/i);
    } finally {
      s.query = query;
    }
    await history.showAnnotated(cwd, depot, "2");
    const snapshot = v.window.activeTextEditor;
    snapshot.selection = new v.Selection(0, 0, 0, 0);
    const pinned = await history.lineContext(snapshot);
    assert.equal(pinned.view, "snapshot");
    assert.equal(pinned.snapshotChange, second);
    assert.deepEqual(pinned.origins, [
      { firstLine: 1, lastLine: 1, origin: "submitted", change: first },
    ]);
    const annotation = await v.window.showTextDocument(
      await v.workspace.openTextDocument(
        snapshot.document.uri.with({
          scheme: "p4-annotate",
          path: "/line-context-test.txt.annotate",
        }),
      ),
    );
    annotation.selection = new v.Selection(1, 0, 1, 0);
    assert.deepEqual(
      await history.lineContext(annotation),
      pinned,
      "Raw annotation header has no file line",
    );
    s.query = (dir, args, options) =>
      query(
        dir,
        args[0] === "info" ? ["-c", "peer-workspace", "info"] : args,
        options,
      );
    try {
      await assert.rejects(
        history.lineContext(annotation),
        /different Perforce connection/,
      );
    } finally {
      s.query = query;
    }
    const shelved = v.Uri.from({
      scheme: "p4-revision",
      path: "/sample.txt",
      query: JSON.stringify({
        cwd,
        depot: "//depot/sample.txt",
        version: "@=" + process.env.P4_WORKBENCH_TEST_CL,
      }),
    });
    const shelf = await v.window.showTextDocument(
      await v.workspace.openTextDocument(shelved),
    );
    await assert.rejects(history.lineContext(shelf), /select a submitted/i);
  } finally {
    if (doc.isDirty) assert.ok(await doc.save());
    await raw(["revert", file]);
  }
};

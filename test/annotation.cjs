const assert = require("node:assert/strict");
const path = require("node:path");
const v = require("vscode");

function checkVisibleAnnotations(history, document) {
  const last = document.lineCount - 2;
  assert.ok(last > 60);
  const range = (line) => new v.Range(line, 0, line, 0);
  const pane = () => ({
    document,
    selection: new v.Selection(0, 0, 0, 0),
    visibleRanges: [],
    updates: [],
    setDecorations(_type, marks) {
      this.updates.push(marks);
    },
  });
  const editor = pane();
  history.paint(editor);
  assert.equal(editor.updates.at(-1).length, 0);

  editor.visibleRanges = [range(0), range(last)];
  history.paintVisibleOrigins(editor);
  const folded = editor.updates.at(-1).map((m) => m.range.start.line);
  assert.ok(folded.includes(0) && folded.includes(last));
  assert.ok(!folded.includes(Math.floor(last / 2)));
  assert.deepEqual(
    folded,
    [...new Set(folded)].sort((a, b) => a - b),
  );
  const updates = editor.updates.length;
  history.selection(editor);
  assert.equal(editor.updates.length, updates);

  const changedLine = document
    .getText()
    .split(/\r?\n/)
    .findIndex((text) => text.includes("export: 60"));
  assert.ok(changedLine >= 0 && folded.includes(changedLine));
  editor.selection = new v.Selection(changedLine, 0, changedLine, 0);
  history.selection(editor);
  const selectedMarks = editor.updates.at(-1);
  const styleAt = (line) =>
    selectedMarks.find((m) => m.range.start.line === line).renderOptions.before;
  assert.equal(styleAt(changedLine).fontWeight, "bold");
  assert.equal(styleAt(0).fontWeight, "normal");

  const other = pane();
  other.visibleRanges = [range(last)];
  history.paint(other);
  assert.ok(!other.updates.at(-1).some((m) => m.range.start.line === 0));
  const otherUpdates = other.updates.length;
  editor.visibleRanges = [range(1), range(4)];
  history.paintVisibleOrigins(editor);
  const nearby = editor.updates.at(-1).map((m) => m.range.start.line);
  assert.ok(nearby.includes(1) && nearby.includes(4) && !nearby.includes(last));
  assert.equal(new Set(nearby).size, nearby.length);
  assert.equal(other.updates.length, otherUpdates);
  assert.ok(history.provideHover(document, new v.Position(last, 0)));

  editor.visibleRanges = [];
  history.paintVisibleOrigins(editor);
  assert.equal(editor.updates.at(-1).length, 0);
  editor.visibleRanges = [range(last)];
  history.paintVisibleOrigins(editor);
  assert.ok(editor.updates.at(-1).some((m) => m.range.start.line === last));
}

exports.testAnnotation = async function (api, cwd) {
  const file = v.Uri.file(path.join(cwd, "timeouts.ts"));
  const history = api.history;
  await v.commands.executeCommand("p4Workbench.workingAnnotation", file);
  const editor = v.window.activeTextEditor;
  const doc = editor.document;
  checkVisibleAnnotations(history, doc);
  const exportLines = doc
    .getText()
    .split(/\r?\n/)
    .map((text, line) => (text.includes("export: 60") ? line : -1))
    .filter((line) => line >= 0);
  assert.ok(exportLines.length > 1);
  editor.selection = new v.Selection(
    exportLines[0] + 1,
    0,
    exportLines[0] + 1,
    0,
  );
  const first = history.originItems();
  assert.equal(
    first[0].command.arguments.at(-2),
    process.env.P4_WORKBENCH_TEST_SECOND_CL,
  );
  assert.equal(first[1].label, "teammate");
  assert.equal(
    first[2].label,
    `Lines ${exportLines[0] + 1}–${exportLines[0] + 2}`,
  );

  for (let i = 1; i <= exportLines.length; i++) {
    await v.commands.executeCommand("p4Workbench.nextOriginBlock");
    const index = i % exportLines.length;
    assert.equal(editor.selection.active.line, exportLines[index]);
    assert.equal(
      history.originItems()[2].description,
      `Block ${index + 1} of ${exportLines.length}`,
    );
  }

  const second = await v.window.showTextDocument(doc, {
    viewColumn: v.ViewColumn.Beside,
    preview: false,
  });
  second.selection = new v.Selection(0, 0, 0, 0);
  history.paint(second);
  assert.equal(history.originItems()[1].label, "workbench");
  assert.equal(editor.selection.active.line, exportLines[0]);
  const last = doc.lineCount - 1;
  second.selection = new v.Selection(last, 0, last, 0);
  assert.deepEqual(history.originItems(), []);
  history.nextBlock();
  assert.equal(second.selection.active.line, last);

  await v.commands.executeCommand("p4Workbench.workingAnnotation", file);
  assert.deepEqual(history.originItems(), []);
  await v.commands.executeCommand("workbench.action.closeActiveEditor");
};

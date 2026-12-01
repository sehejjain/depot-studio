const assert = require("node:assert/strict");
const path = require("node:path");
const v = require("vscode");

exports.testAnnotation = async function (api, cwd) {
  const file = v.Uri.file(path.join(cwd, "timeouts.ts"));
  const history = api.history;
  await v.commands.executeCommand("p4Workbench.workingAnnotation", file);
  const editor = v.window.activeTextEditor;
  const doc = editor.document;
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

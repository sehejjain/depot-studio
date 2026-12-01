const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const v = require("vscode");
const { descriptions } = require("./changes.cjs");

const indent = (description) => description.replaceAll("\n", "\n\t");

async function replace(doc, from, to) {
  const index = doc.getText().indexOf(from);
  assert.notEqual(index, -1);
  const edit = new v.WorkspaceEdit();
  edit.replace(
    doc.uri,
    new v.Range(doc.positionAt(index), doc.positionAt(index + from.length)),
    to,
  );
  assert.ok(await v.workspace.applyEdit(edit));
}

exports.testChangeEditor = async function (api, cwd) {
  const { session, changeEditor } = api;
  const opened = path.join(cwd, "default-draft.txt");
  fs.writeFileSync(opened, "Keep this file in the default changelist.\n");
  await session.raw(cwd, ["add", opened]);
  const editor = await v.commands.executeCommand("depotStudio.newChange");
  const doc = editor.document;
  assert.equal(doc.languageId, "depot-changespec");
  const ranges = await v.commands.executeCommand(
    "vscode.executeFoldingRangeProvider",
    doc.uri,
  );
  assert.ok(
    ranges.some(
      (range) => range.start === 0 && range.end < editor.selection.start.line,
    ),
  );
  assert.equal(doc.getText(editor.selection), "<enter description here>");
  assert.doesNotMatch(doc.getText(), /\/\/depot\/default-draft\.txt/);
  const tab = () =>
    v.window.tabGroups.all
      .flatMap((group) => group.tabs)
      .find(
        (t) =>
          t.input instanceof v.TabInputText &&
          t.input.uri.toString() === doc.uri.toString(),
      );
  assert.equal(tab().isPreview, false);
  const lenses = await v.commands.executeCommand(
    "vscode.executeCodeLensProvider",
    doc.uri,
  );
  assert.ok(
    lenses.some((l) => l.command?.command === "depotStudio.applyChangeSpec"),
  );
  await assert.rejects(
    changeEditor.apply(doc.uri),
    /Enter a changelist description/,
  );

  const pending = () => session.query(cwd, ["changes", "-l", "-s", "pending"]);
  const before = (await pending()).length;
  await replace(doc, "<enter description here>", indent(descriptions.draft));
  await v.window.showTextDocument(v.Uri.file(opened));
  assert.ok(tab(), "clicking away keeps the draft tab");
  assert.equal((await changeEditor.open(cwd, "new")).document, doc);
  assert.ok(await doc.save());
  assert.equal(
    (await pending()).length,
    before,
    "local save does not create a changelist",
  );

  await Promise.all([changeEditor.apply(doc.uri), changeEditor.apply(doc.uri)]);
  const after = await pending();
  assert.equal(
    after.length,
    before + 1,
    "a double click creates one changelist",
  );
  const change = after.find((row) => row.desc.trim() === descriptions.draft);
  assert.match(change.change, /^[1-9]\d{6}$/);
  const rows = await session.query(cwd, ["opened", opened]);
  assert.equal(rows[0].change, "default");
  const numbered = await changeEditor.open(cwd, change.change);
  assert.equal(
    path.basename(numbered.document.fileName),
    "#" + change.change + ".changespec",
  );
  await changeEditor.apply(doc.uri);
  assert.equal(
    (await pending()).length,
    after.length,
    "retrying the former new draft is harmless",
  );

  const form = numbered.document;
  const original = form.getText();
  await replace(form, "Change:\t" + change.change, "Change:\t9000000");
  await assert.rejects(changeEditor.apply(form.uri), /Change field unchanged/);
  await replace(form, "Change:\t9000000", "Change:\t" + change.change);
  await replace(form, indent(descriptions.draft), indent(descriptions.first));
  await session.raw(cwd, ["change", "-i"], {
    input: original.replace(
      indent(descriptions.draft),
      indent(descriptions.offline),
    ),
  });
  await assert.rejects(
    changeEditor.apply(form.uri),
    /server changelist changed/,
  );
  assert.ok(
    form.getText().includes(indent(descriptions.first)),
    "a failed apply preserves the local draft",
  );
  await replace(form, indent(descriptions.first), indent(descriptions.draft));
  await changeEditor.refresh(form.uri);
  assert.ok(form.getText().includes(indent(descriptions.offline)));
  await replace(form, indent(descriptions.offline), indent(descriptions.first));
  await changeEditor.apply(form.uri);
  assert.equal(
    (await pending()).find((r) => r.change === change.change).desc.trim(),
    descriptions.first,
  );

  async function closeDraft(document) {
    const tab = v.window.tabGroups.all
      .flatMap((group) => group.tabs)
      .find(
        (t) =>
          t.input instanceof v.TabInputText &&
          t.input.uri.toString() === document.uri.toString(),
      );
    assert.ok(tab);
    assert.ok(await v.window.tabGroups.close(tab));
  }
  const clean = form.getText();
  await closeDraft(form);
  await session.raw(cwd, ["change", "-i"], {
    input: clean.replace(
      indent(descriptions.first),
      indent(descriptions.second),
    ),
  });
  const reopened = (await changeEditor.open(cwd, change.change)).document;
  assert.ok(
    reopened.getText().includes(indent(descriptions.second)),
    "a clean closed draft follows the server on reopen",
  );
  await replace(
    reopened,
    indent(descriptions.second),
    indent(descriptions.first),
  );
  assert.ok(await reopened.save());
  await closeDraft(reopened);
  await session.raw(cwd, ["change", "-i"], {
    input: clean.replace(
      indent(descriptions.first),
      indent(descriptions.offline),
    ),
  });
  const recovered = (await changeEditor.open(cwd, change.change)).document;
  assert.ok(
    recovered.getText().includes(indent(descriptions.first)),
    "a saved local edit survives closing and a conflicting server change",
  );
  await assert.rejects(
    changeEditor.apply(recovered.uri),
    /server changelist changed/,
  );
  const state = session.state.workspaceState.get(
    "changeDraft:" + recovered.uri.toString(),
  );
  assert.match(state.originalHash, /^[a-f0-9]{64}$/);
  assert.equal(JSON.stringify(state).includes("Description:"), false);

  await session.raw(cwd, ["revert", opened]);
  fs.unlinkSync(opened);
};

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const v = require("vscode");
const { descriptions } = require("./changes.cjs");

exports.checkFileHistoryWorking = async function (api, fixtureFile) {
  const { session, fileHistory: view } = api;
  const cwd = path.dirname(fixtureFile.fsPath);
  const dir = fs.mkdtempSync(path.join(cwd, "working-history-"));
  const disk = path.join(dir, "note #1.txt");
  const local = v.Uri.file(disk);
  const depot = "//depot/" + path.basename(dir) + "/note %231.txt";
  const raw = (args, input) => session.raw(cwd, args, { input });
  const submit = () => raw(["submit", "-d", descriptions.second, depot]);
  fs.writeFileSync(disk, "first version\n");
  await raw(["add", "-f", disk]);
  await submit();
  await raw(["delete", depot]);
  await submit();
  for (let rev = 3; rev <= 52; rev++) {
    if (rev > 3) await raw(["edit", depot]);
    fs.writeFileSync(disk, "version " + rev + "\n");
    if (rev === 3) await raw(["add", "-f", disk]);
    await submit();
  }
  const before = await raw(["have", depot]);
  const originalContents = fs.readFileSync(disk, "utf8");
  await raw(["edit", depot]);
  const doc = await v.workspace.openTextDocument(local);
  await v.window.showTextDocument(doc, { preview: false });
  const edit = new v.WorkspaceEdit();
  edit.insert(local, new v.Position(0, 0), "unsaved line\n");
  assert.ok(await v.workspace.applyEdit(edit));
  const workingText = doc.getText();

  async function checkDiff(item, version, expectedText) {
    await v.commands.executeCommand(
      "p4Workbench.fileHistoryCompareWorking",
      item,
    );
    const input = v.window.tabGroups.activeTabGroup.activeTab?.input;
    assert.ok(input instanceof v.TabInputTextDiff, "A native diff opened");
    assert.equal(input.original.scheme, "p4-revision");
    assert.equal(JSON.parse(input.original.query).version, version);
    assert.equal(JSON.parse(input.original.query).depot, depot);
    assert.equal(input.modified.toString(), local.toString());
    assert.equal(
      (await v.workspace.openTextDocument(input.original)).getText(),
      expectedText,
    );
    const working = await v.workspace.openTextDocument(input.modified);
    assert.ok(working.isDirty);
    assert.equal(working.getText(), workingText);
  }

  try {
    await view.open(local);
    assert.equal(
      (await view.getChildren()).at(-1).command.command,
      "p4Workbench.moreFileHistory",
    );
    await view.more();
    const revisions = await view.getChildren();
    assert.equal(revisions.at(-1).id, depot + "#1");
    await checkDiff(revisions.at(-1), "#1", "first version\n");
    await checkDiff(revisions.at(-2), "#2", "");

    await view.open(fixtureFile);
    await view.openDepot(cwd, depot);
    await checkDiff((await view.getChildren())[0], "#52", originalContents);
    assert.equal(await raw(["have", depot]), before);
    assert.equal(fs.readFileSync(disk, "utf8"), originalContents);
  } finally {
    await v.window.showTextDocument(doc);
    await v.commands.executeCommand("workbench.action.files.revert");
    await raw(["revert", "-a", depot]);
  }

  await view.openDepot(cwd, depot);
  const [latest] = await view.getChildren();
  fs.renameSync(disk, disk + ".held");
  try {
    await assert.rejects(
      view.compareWorking(latest),
      /working copy is missing/i,
    );
    assert.equal(fs.existsSync(disk), false);
  } finally {
    fs.renameSync(disk + ".held", disk);
  }

  const unmapped = path.join(dir, "unmapped-client");
  fs.mkdirSync(unmapped);
  const client = path.basename(dir) + "-other";
  await raw(
    ["client", "-i"],
    [
      "Client: " + client,
      "Root: " + unmapped,
      "View:",
      "\t//depot/another-folder/... //" + client + "/another-folder/...",
      "",
    ].join("\n"),
  );
  const config = path.join(unmapped, process.env.P4CONFIG);
  fs.writeFileSync(config, "P4CLIENT=" + client + "\n");
  try {
    await view.openDepot(unmapped, depot);
    const [outside] = await view.getChildren();
    assert.ok(outside);
    await assert.rejects(
      view.compareWorking(outside),
      /mapped working copy|client view/i,
    );
  } finally {
    await raw(["client", "-d", client]);
    fs.unlinkSync(config);
    fs.rmdirSync(unmapped);
  }
  await view.open(fixtureFile);
  await assert.rejects(view.compareWorking(latest), /select a revision/i);
};

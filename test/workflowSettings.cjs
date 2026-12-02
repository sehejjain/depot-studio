const assert = require("node:assert/strict");
const v = require("vscode");

exports.checkWorkflowSettings = async function (api, file, firstCl) {
  const folders = v.workspace.workspaceFolders;
  assert.ok(
    folders.length >= 2,
    "Run the settings check in a multi-root window",
  );
  const scope = v.workspace.getConfiguration("p4Workbench", file);
  const key = "treePageSize";
  const { Global, Workspace, WorkspaceFolder } = v.ConfigurationTarget;
  const settings = (uri) =>
    api.settingsFor(uri).find((row) => row.key === "p4Workbench." + key);
  const submitted = (await api.changes.getChildren()).find(
    (row) => row.kind === "submitted",
  );
  const checkPage = async (size, source) => {
    const setting = settings(file);
    assert.equal(setting.description, String(size));
    assert.match(setting.detail, source);
    api.changes.clear();
    const rows = await api.changes.getChildren(submitted);
    assert.equal(rows.length, size + 1);
    assert.equal(rows.at(-1).kind, "more");
  };
  try {
    await scope.update(key, 4, Global);
    await scope.update(key, 3, Workspace);
    await scope.update(key, 2, WorkspaceFolder);
    await checkPage(2, /Folder overrides Workspace and User/);
    assert.equal(settings(folders[1].uri).description, "3");
    assert.match(settings(folders[1].uri).detail, /Workspace overrides User/);
    const node = await api.changes.revealSubmitted(
      api.changeTree,
      api.session.cwd,
      firstCl,
    );
    assert.equal(node.value, firstCl);
    const rows = await api.changes.getChildren(submitted);
    assert.equal(rows.filter((row) => row.value === firstCl).length, 1);
    for (
      let i = 0;
      !api.changeTree.selection.some((row) => row.value === firstCl) && i < 40;
      i++
    )
      await new Promise((resolve) => setTimeout(resolve, 25));
    assert.ok(api.changeTree.selection.some((row) => row.value === firstCl));
    await scope.update(key, undefined, WorkspaceFolder);
    await scope.update(key, undefined, Workspace);
    assert.equal(settings(file).description, "4");
    assert.match(settings(file).detail, /User$/);
    await scope.update(key, 3, Workspace);
    assert.equal(settings(file).description, "3");
    const after = await api.changes.getChildren(submitted);
    assert.ok(after.some((row) => row.label === "Show 3 more…"));
  } finally {
    for (const level of [WorkspaceFolder, Workspace, Global])
      await scope.update(key, undefined, level);
    api.changes.clear();
  }
};

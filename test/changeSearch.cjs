const assert = require("node:assert/strict");
const v = require("vscode");

exports.checkChangeSearch = async function (file, pages) {
  const open = () => v.commands.executeCommand("p4Workbench.search");
  const search = await open();
  try {
    assert.equal(search.viewType, "p4Workbench.changeSearch");
    assert.match(search.webview.html, /Filter loaded results/);
    await v.window.showTextDocument(file, { preview: false });
    const reopened = await open();
    assert.equal(
      reopened,
      search,
      "Returning to search reveals the existing results tab",
    );
    assert.equal(
      v.window.tabGroups.all
        .flatMap((group) => group.tabs)
        .filter(
          (tab) =>
            tab.input instanceof v.TabInputWebview &&
            tab.input.viewType.endsWith("p4Workbench.changeSearch"),
        ).length,
      1,
    );
  } finally {
    search.dispose();
  }

  const pending = pages.pick(["sample.txt", "new.txt"], {
    title: "Select files for review",
    canPickMany: true,
  });
  await v.window.showTextDocument(file, { preview: false });
  const picker = v.window.tabGroups.all
    .flatMap((group) => group.tabs)
    .find(
      (tab) =>
        tab.input instanceof v.TabInputWebview &&
        tab.input.viewType.endsWith("p4Workbench.selection"),
    );
  assert.ok(picker, "Moving to a file leaves the selection tab available");
  await v.window.tabGroups.close(picker);
  assert.equal(await pending, undefined, "Closing a choice cancels it");
};

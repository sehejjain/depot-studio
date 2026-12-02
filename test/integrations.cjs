const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const v = require("vscode");
const { descriptions, newChangeSpec } = require("./changes.cjs");

exports.checkIntegrations = async function (api, file) {
  const cwd = path.dirname(file.fsPath);
  const p4 = (args, input) => api.session.raw(cwd, args, { input });
  const submit = async (edits) => {
    const created = await p4(
      ["change", "-i"],
      newChangeSpec(descriptions.second),
    );
    const cl = created.match(/Change (\d+)/)[1];
    assert.match(cl, /^\d{7}$/);
    await edits(cl);
    await p4(["submit", "-c", cl]);
  };
  const open = async (name) => {
    const result = await v.commands.executeCommand(
      "p4Workbench.integrations",
      v.Uri.file(path.join(cwd, name)),
    );
    assert.ok(result?.panel, "Opens a persistent integration history page");
    return result;
  };
  const checkDiff = async (name, how, from, to) => {
    const result = await open(name);
    try {
      const records = await api.session.query(cwd, [
        "integrated",
        "-m",
        "101",
        "//depot/" + name,
      ]);
      assert.ok(result.panel.webview.html.includes(how));
      const index = records.findIndex((record) => record.how === how);
      assert.ok(index >= 0);
      await result.compareRecord(index);
      await new Promise((resolve) => setTimeout(resolve, 100));
      const tab = v.window.tabGroups.activeTabGroup.activeTab;
      assert.ok(tab.input instanceof v.TabInputTextDiff, "Opens a native diff");
      const revision = (uri) => {
        const { depot, version } = JSON.parse(uri.query);
        return depot + version;
      };
      assert.deepEqual(
        [revision(tab.input.original), revision(tab.input.modified)],
        [from, to],
      );
      const read = async (uri) =>
        (await v.workspace.openTextDocument(uri)).getText();
      return Promise.all([read(tab.input.original), read(tab.input.modified)]);
    } finally {
      result.panel.dispose();
    }
  };
  const source = "//depot/timeouts.ts";
  const branch = "//depot/branch & history.ts";
  const moved = "//depot/after-move.ts";
  const mirror = "//depot/deletion-target.ts";
  const binary = "//depot/integration.bin";
  const binCopy = "//depot/branched.bin";
  const empty = await open("timeouts.ts");
  try {
    assert.match(empty.panel.webview.html, /No submitted integrations/);
  } finally {
    empty.panel.dispose();
  }
  await submit(async (cl) => {
    await p4(["integrate", "-c", cl, source, branch]);
    fs.writeFileSync(path.join(cwd, "integration.bin"), Buffer.from([0, 1, 2]));
    await p4(["add", "-t", "binary", "-c", cl, binary]);
  });
  const sourceSide = await checkDiff(
    "timeouts.ts",
    "branch into",
    source + "#2",
    branch + "#1",
  );
  assert.equal(sourceSide[0], sourceSide[1]);
  const targetSide = await checkDiff(
    "branch & history.ts",
    "branch from",
    source + "#2",
    branch + "#1",
  );
  assert.deepEqual(sourceSide, targetSide);
  const detailsPage = await open("branch & history.ts");
  try {
    const change = await detailsPage.openChange(0);
    try {
      assert.match(change.webview.html, /Extend timeouts for bulk requests/);
    } finally {
      change.dispose();
    }
  } finally {
    detailsPage.panel.dispose();
  }

  await submit(async (cl) => {
    await p4(["edit", "-c", cl, branch]);
    fs.appendFileSync(
      path.join(cwd, "branch & history.ts"),
      "\n// Move with edits.\n",
    );
    await p4(["move", "-c", cl, branch, moved]);
    await p4(["integrate", "-c", cl, binary, binCopy]);
  });
  const move = await checkDiff(
    "after-move.ts",
    "moved from",
    branch + "#1",
    moved + "#1",
  );
  assert.ok(!move[0].includes("Move with edits."));
  assert.ok(move[1].includes("Move with edits."));
  const binPage = await open("branched.bin");
  try {
    await assert.rejects(binPage.compareRecord(0), /binary revision/);
  } finally {
    binPage.panel.dispose();
  }
  await submit((cl) => p4(["integrate", "-c", cl, moved, mirror]));
  await submit((cl) => p4(["delete", "-c", cl, moved]));
  await submit(async (cl) => {
    await p4(["integrate", "-c", cl, moved, mirror]);
    await p4(["resolve", "-at", mirror]);
  });
  const removed = await checkDiff(
    "deletion-target.ts",
    "delete from",
    mirror + "#1",
    mirror + "#2",
  );
  assert.ok(removed[0].includes("Move with edits."));
  assert.equal(removed[1], "");
};

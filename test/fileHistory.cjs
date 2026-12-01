const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const v = require("vscode");
const { descriptions, assertTestChange } = require("./changes.cjs");

exports.checkFileHistory = async function (api, file) {
  const view = api.fileHistory;
  const cwd = path.dirname(file.fsPath);
  await view.open(file);
  const rows = await view.getChildren();
  assert.deepEqual(
    rows.map((item) => item.id),
    ["//depot/sample.txt#2", "//depot/sample.txt#1"],
  );
  const latest = rows[0];
  const [, data] = latest.command.arguments;
  assertTestChange(data);
  assert.equal(latest.label, "rev 2 · #" + data.change);
  assert.equal(
    latest.description,
    "Extend timeouts for bulk requests · teammate · edit",
  );
  assert.equal(latest.command.command, "depotStudio.revisionDiff");
  assert.ok(latest.tooltip.includes(descriptions.second));
  const detail = await view.details(latest);
  try {
    assert.ok(
      detail.webview.html.includes(descriptions.second.split("\n\n")[1]),
    );
    assert.deepEqual(
      await view.getChildren(),
      rows,
      "Reading a changelist keeps the file history",
    );
    const other = fs.mkdtempSync(path.join(cwd, "history-client-"));
    fs.writeFileSync(
      path.join(other, process.env.P4CONFIG),
      "P4CLIENT=peer-workspace\n",
    );
    try {
      await api.session.connect(other);
      assert.equal(api.session.info.clientName, "peer-workspace");
      assert.deepEqual(
        await view.getChildren(),
        [],
        "A workspace switch clears the old file history",
      );
    } finally {
      await api.session.connect(cwd);
      fs.unlinkSync(path.join(other, process.env.P4CONFIG));
      fs.rmdirSync(other);
    }
  } finally {
    detail.dispose();
  }

  const pending = v.Uri.file(path.join(cwd, "new.txt"));
  await view.open(pending);
  assert.deepEqual(
    await view.getChildren(),
    [],
    "A pending add has no submitted revisions",
  );
  await view.openDepot(cwd, data.depotFile);
  assert.deepEqual(
    (await view.getChildren()).map((item) => item.id),
    rows.map((item) => item.id),
  );

  const depot = "//depot/paged.txt";
  const originalList = api.history.list;
  const pages = [];
  let unblock;
  let started;
  const firstRequest = new Promise((resolve) => {
    started = resolve;
  });
  api.history.list = async function (dir, spec, count, signal) {
    if (spec === "//depot/slow.txt") {
      started();
      await new Promise((resolve) => {
        unblock = resolve;
      });
      return [];
    }
    if (!spec.startsWith(depot))
      return originalList.call(this, dir, spec, count, signal);
    pages.push(spec);
    const newest = Number(spec.split("#")[1] || 53);
    return Array.from({ length: Math.min(count, newest) }, (_, i) => ({
      ...data,
      rev: String(newest - i),
      change: String(1837500 + newest - i),
      depotFile: depot,
    }));
  };
  try {
    const slow = view.openDepot(cwd, "//depot/slow.txt");
    await firstRequest;
    await view.openDepot(cwd, depot);
    unblock();
    await slow;
    const first = await view.getChildren();
    assert.equal(first.at(-1).command.command, "depotStudio.moreFileHistory");
    await Promise.all([view.more(), view.more()]);
    const all = await view.getChildren();
    assert.deepEqual(pages, [depot, depot + "#3"]);
    assert.equal(all.length, 53);
    assert.equal(all[0].id, depot + "#53");
    assert.equal(all.at(-1).id, depot + "#1");
  } finally {
    unblock?.();
    api.history.list = originalList;
    await view.open(file);
  }
};

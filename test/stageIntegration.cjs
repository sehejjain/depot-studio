const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const v = require("vscode");
const { descriptions, newChangeSpec } = require("./changes.cjs");

exports.testStageIntegration = async function (api, cwd) {
  const s = api.session;
  const branch = "stage-one-file";
  const depot = "//depot/stage-test";
  const mapping = (source) =>
    s.raw(cwd, ["branch", "-i"], {
      input: `Branch: ${branch}\nView:\n\t${depot}/${source}/... ${depot}/target/...\n`,
    });
  const query = (args) => s.query(cwd, args);
  const raw = (args) => s.raw(cwd, args);
  const sourceDir = path.join(cwd, "stage-test", "source");
  fs.mkdirSync(sourceDir, { recursive: true });
  const fileName = "literal #1.txt";
  for (const name of [fileName, "sibling.txt"]) {
    const file = path.join(sourceDir, name);
    fs.writeFileSync(file, "first revision\n");
    await raw(["add", "-f", file]);
  }
  await raw(["submit", "-d", descriptions.first, depot + "/source/..."]);
  await mapping("source");
  const [row] = await query([
    "integrate",
    "-n",
    "-b",
    branch,
    depot + "/target/literal %231.txt",
  ]);
  assert.equal(row.fromFile, depot + "/source/literal %231.txt");
  const reviewedFile = (row, reverse) => ({
    cwd,
    generation: s.generation,
    branch,
    reverse,
    source: row.fromFile,
    target: row.depotFile,
    action: row.action,
    clientFile: row.clientFile,
    startFromRev: row.startFromRev,
    endFromRev: row.endFromRev,
    workRev: row.workRev,
  });
  const review = reviewedFile(row, false);
  const result = await s.raw(cwd, ["change", "-i"], {
    input: newChangeSpec(descriptions.draft),
  });
  const cl = result.match(/Change (\d+) created/)[1];
  const staged = () => query(["opened", "-c", cl]);
  const pick = s.pages.pick;
  let confirm = async (choices) => choices[0];
  s.pages.pick = async (choices, options) =>
    options.actionLabel === "Stage file"
      ? confirm(choices)
      : choices.find((choice) => choice.id === cl);
  try {
    await assert.rejects(
      api.stageIntegration({ ...review, generation: -1 }),
      /preview changed/i,
    );
    await assert.rejects(
      api.stageIntegration({ ...review, target: depot + "/target/..." }),
      /preview changed/i,
    );
    confirm = async () => undefined;
    await api.stageIntegration(review);
    assert.equal((await staged()).length, 0);

    confirm = async (choices) => {
      await mapping("other");
      return choices[0];
    };
    await assert.rejects(api.stageIntegration(review), /preview changed/i);
    assert.equal((await staged()).length, 0);
    await mapping("source");

    confirm = async (choices) => choices[0];
    fs.mkdirSync(path.dirname(row.clientFile), { recursive: true });
    fs.writeFileSync(row.clientFile, "local file awaiting reconciliation\n");
    await assert.rejects(api.stageIntegration(review), /reconcile local/i);
    assert.equal(
      fs.readFileSync(row.clientFile, "utf8"),
      "local file awaiting reconciliation\n",
    );
    fs.unlinkSync(row.clientFile);

    // A later source submission must not change what the user approved.
    confirm = async (choices) => {
      await raw(["edit", review.source]);
      fs.writeFileSync(
        path.join(sourceDir, fileName),
        "updated after preview\n",
      );
      await raw(["submit", "-d", descriptions.second, review.source]);
      return choices[0];
    };
    await api.stageIntegration(review);
    const opened = await staged();
    assert.deepEqual(
      opened.map((r) => [r.depotFile, r.change]),
      [[review.target, cl]],
    );
    assert.equal(fs.readFileSync(row.clientFile, "utf8"), "first revision\n");
    confirm = async (choices) => choices[0];
    await assert.rejects(api.stageIntegration(review), /already open/i);

    const doc = await v.workspace.openTextDocument(v.Uri.file(row.clientFile));
    const edit = new v.WorkspaceEdit();
    edit.insert(doc.uri, new v.Position(0, 0), "unsaved\n");
    assert.ok(await v.workspace.applyEdit(edit));
    await assert.rejects(api.stageIntegration(review), /unsaved/i);
    // Perforce keeps a branched file read-only until it is reopened for edit.
    fs.chmodSync(row.clientFile, fs.statSync(row.clientFile).mode | 0o200);
    assert.ok(await doc.save());
    assert.equal((await staged()).length, 1);

    const original = depot + "/source/sibling.txt";
    const branched = depot + "/target/sibling.txt";
    await raw(["integrate", "-b", branch, branched]);
    await raw(["submit", "-d", descriptions.main, branched]);
    for (const [side, file] of [
      ["source", original],
      ["target", branched],
    ]) {
      await raw(["edit", file]);
      fs.writeFileSync(
        path.join(cwd, "stage-test", side, "sibling.txt"),
        side + " edit\n",
      );
      await raw(["submit", "-d", descriptions.second, file]);
    }
    const [reverse] = await query([
      "integrate",
      "-n",
      "-b",
      branch,
      "-r",
      original,
    ]);
    assert.equal(reverse.fromFile, branched);
    assert.equal(reverse.depotFile, original);
    assert.equal(reverse.action, "integrate");
    const lastChange = await raw(["counter", "change"]);
    await api.stageIntegration(reviewedFile(reverse, true));
    const remaining = await query(["resolve", "-n", "-c", cl, original]);
    assert.ok(
      remaining.some((r) => r.fromFile === branched),
      "Conflicting edit still needs a resolve",
    );
    assert.equal(await raw(["counter", "change"]), lastChange);
    assert.ok(
      (await staged()).some(
        (r) => r.depotFile === original && r.action === "integrate",
      ),
    );
  } finally {
    s.pages.pick = pick;
    for (const row of await staged())
      await raw(["revert", "-c", cl, row.depotFile]);
    await raw(["change", "-d", cl]);
  }
};

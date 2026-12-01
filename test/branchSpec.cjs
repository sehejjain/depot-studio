const v = require("vscode");
const assert = require("node:assert/strict");

exports.testBranchSpec = async function (api, cwd) {
  const { actions, session } = api;
  const names = async () =>
    (await session.query(cwd, ["branches"])).map((row) => row.branch);
  const initial = await names();
  const source = "teammate-mapping";
  const original = await session.raw(cwd, ["branch", "-o", source]);
  const sourceRow = (await session.query(cwd, ["branch", "-o", source]))[0];
  const pages = session.pages;
  const input = pages.input;
  async function open(name, from) {
    pages.input = async (options) => {
      if (name === undefined) return undefined;
      assert.equal(await options.validateInput(name), undefined);
      return name;
    };
    return actions.newBranch(cwd, from);
  }
  async function replace(editor, from, to) {
    const doc = editor.document;
    const offset = doc.getText().indexOf(from);
    assert.ok(offset >= 0);
    assert.ok(
      await editor.edit((e) =>
        e.replace(
          new v.Range(
            doc.positionAt(offset),
            doc.positionAt(offset + from.length),
          ),
          to,
        ),
      ),
    );
  }
  try {
    assert.equal(await open(undefined), undefined);
    const missing = "missing-test-branch";
    await assert.rejects(
      actions.spec("branch", missing, cwd),
      /no longer exists/,
    );
    await assert.rejects(actions.newBranch(cwd, missing), /no longer exists/);
    pages.input = async (opts) => {
      for (const value of [
        "",
        "new branch",
        "-rename",
        "other*",
        "mine@1",
        "mine\nOwner: other",
      ])
        assert.ok(await opts.validateInput(value));
      assert.match(await opts.validateInput(source), /already uses this name/);
      return undefined;
    };
    await actions.newBranch(cwd);
    const fresh = "workbench-release";
    const editor = await open(fresh);
    assert.ok(actions.isForm(editor.document));
    assert.match(
      editor.document.getText(editor.selection),
      /\/\/depot\/\.\.\./,
    );
    assert.deepEqual(
      await names(),
      initial,
      "opening a draft leaves the server untouched",
    );
    const view = "//depot/main/... //depot/release/...";
    await replace(editor, "//depot/... //depot/...", view);
    await actions.applySpec(async () => false);
    assert.deepEqual(await names(), initial, "cancel keeps the mapping local");
    await actions.applySpec(async () => true);
    const [created] = await session.query(cwd, ["branch", "-o", fresh]);
    assert.equal(created.View0, view);
    const copy = "copy-of-teammate";
    const duplicated = await open(copy, source);
    assert.doesNotMatch(duplicated.document.getText(), /^(Update|Access):/m);
    await actions.applySpec(async () => true);
    const [copied] = await session.query(cwd, ["branch", "-o", copy]);
    assert.equal(copied.Owner, session.info.userName);
    assert.equal(copied.View0, sourceRow.View0);
    assert.equal(copied.Options, sourceRow.Options);
    assert.equal(await session.raw(cwd, ["branch", "-o", source]), original);

    const raced = "claimed-while-open";
    const pending = await open(raced);
    await replace(pending, "//depot/... //depot/...", view);
    const competing = view.replace("/release/", "/competing/");
    await assert.rejects(
      actions.applySpec(async () => {
        await session.raw(cwd, ["branch", "-i"], {
          input: "Branch: " + raced + "\nView:\n\t" + competing + "\n",
        });
        return true;
      }),
      /already uses this name/,
    );
    assert.equal(
      (await session.query(cwd, ["branch", "-o", raced]))[0].View0,
      competing,
    );
    const stale = await actions.spec("branch", fresh, cwd);
    await replace(stale, view, "//depot/main/... //depot/other/...");
    await assert.rejects(
      actions.applySpec(async () => {
        await session.raw(cwd, ["branch", "-d", fresh]);
        return true;
      }),
      /server specification changed/,
    );
    assert.ok(
      !(await names()).includes(fresh),
      "applying a deleted mapping cannot recreate it",
    );
  } finally {
    pages.input = input;
  }
};

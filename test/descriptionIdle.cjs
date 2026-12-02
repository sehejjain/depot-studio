const assert = require("node:assert/strict");
const { setTimeout: delay } = require("node:timers/promises");
const { isDeepStrictEqual } = require("node:util");
const v = require("vscode");

exports.checkDescriptionIdle = async function ({ session, scm }, cwd) {
  const config = v.workspace.getConfiguration("p4Workbench", v.Uri.file(cwd));
  const setting = "changelistDescriptionRefreshInterval";
  const target = v.ConfigurationTarget.WorkspaceFolder;
  const previous = config.inspect(setting).workspaceFolderValue;
  const expected = [
    "query",
    cwd,
    ["changes", "-l", "-s", "pending", "-c", session.info.clientName],
  ];
  await scm.refresh();
  const { query, raw } = session;
  const calls = [];
  const completions = [];
  session.query = async function (dir, args, options) {
    const call = ["query", dir, args];
    calls.push(call);
    const result = await query.call(this, dir, args, options);
    if (isDeepStrictEqual(call, expected)) {
      // Start observing after the first tick, once editor and tree setup has settled.
      if (!completions.length) calls.length = 0;
      completions.push(performance.now());
    }
    return result;
  };
  session.raw = function (dir, args, options) {
    calls.push(["raw", dir, args]);
    return raw.call(this, dir, args, options);
  };
  try {
    await config.update(setting, 1, target);
    const deadline = performance.now() + 10000;
    while (completions.length < 3 && performance.now() < deadline)
      await delay(50);
    assert.ok(completions.length >= 3, "Recurring metadata reads completed");
    // Include provider callbacks queued by the final metadata response.
    await delay(150);
    assert.deepEqual(calls, completions.slice(1).map(() => expected));
    for (let i = 1; i < completions.length; i++)
      assert.ok(completions[i] - completions[i - 1] >= 950, "No polling burst");
  } finally {
    session.query = query;
    session.raw = raw;
    await config.update(setting, previous, target);
  }
};

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const v = require("vscode");
const { descriptions, newChangeSpec } = require("./changes.cjs");

exports.checkRevisionReads = async function (api, file) {
  const { history, session } = api;
  const cwd = path.dirname(file.fsPath);
  const dir = fs.mkdtempSync(path.join(cwd, "revision-read-"));
  const disk = (name) => path.join(dir, name);
  const depot = (name) => "//depot/" + path.basename(dir) + "/" + name;
  const raw = (args, input) => session.raw(cwd, args, { input });
  const live = new v.CancellationTokenSource();
  const read = (name, version = "#1", token = live.token, provider = history) =>
    provider.provideTextDocumentContent(
      v.Uri.from({
        scheme: "p4-revision",
        path: "/" + name,
        query: JSON.stringify({ cwd, depot: depot(name), version }),
      }),
      token,
    );

  // The 64 KiB preview ends in the middle of an encoded emoji.
  const multibyte = "aa" + "x🌗".repeat(70001);
  const text = new Map([
    ["spacing.txt", Buffer.from(" \t\r\nsecond\n\nno final newline")],
    ["control.txt", Buffer.from([9, 11, 27, 0, 0xfe, 49])],
    ["multibyte.txt", Buffer.from(multibyte)],
    ["empty.txt", Buffer.alloc(0)],
    ["deleted.txt", Buffer.from("removed in revision two\n")],
  ]);
  for (const [name, contents] of text) fs.writeFileSync(disk(name), contents);
  await raw(["add", "-t", "text", ...Array.from(text.keys(), disk)]);
  const utf16 = "utf16.txt";
  fs.writeFileSync(disk(utf16), Buffer.from("\ufeffαβ\r\n", "utf16le"));
  await raw(["add", "-t", "utf16", disk(utf16)]);
  fs.writeFileSync(disk("binary.bin"), Buffer.from([255, 0, 192, 254]));
  await raw(["add", "-t", "binary", disk("binary.bin")]);
  const names = [...text.keys(), utf16];
  if (process.platform !== "win32") {
    try {
      fs.symlinkSync("spacing.txt", disk("link"));
    } catch (error) {
      if (!["EPERM", "EACCES", "ENOTSUP"].includes(error.code)) throw error;
    }
    if (fs.existsSync(disk("link"))) {
      await raw(["add", "-t", "symlink", disk("link")]);
      names.push("link");
    }
  }
  await raw(["submit", "-d", descriptions.first, depot("...")]);
  await raw(["delete", disk("deleted.txt")]);
  await raw(["submit", "-d", descriptions.second, depot("...")]);

  const expected = await Promise.all(
    names.map((name) => raw(["print", "-q", depot(name) + "#1"])),
  );
  const original = session.query;
  const originalRaw = session.raw;
  const batches = [];
  const ordinaryPrints = [];
  let shelf;
  let shelved = false;
  let opened = false;
  session.query = function (at, args, options) {
    if (args.includes("-x")) batches.push({ args, input: options?.input });
    return original.call(this, at, args, options);
  };
  session.raw = function (at, args, options) {
    if (args[0] === "print" && args[1] === "-q") ordinaryPrints.push(args[2]);
    return originalRaw.call(this, at, args, options);
  };
  try {
    const revisions = await Promise.all(names.map((name) => read(name)));
    for (const [i, name] of names.entries())
      assert.equal(revisions[i], expected[i], name + " differs from print -q");
    const batchCommand = process.platform === "win32" ? "files" : "print";
    assert.ok(
      batches.some(
        ({ args, input }) =>
          args[0] === "-x" &&
          args[1] === "-" &&
          args[2] === batchCommand &&
          (batchCommand === "files" || args[3] === "--size") &&
          input.includes(depot("spacing.txt") + "#1") &&
          input.includes(depot("empty.txt") + "#1"),
      ),
      "Concurrent document reads should share a " + batchCommand + " command",
    );
    assert.ok(
      ordinaryPrints.includes(depot("multibyte.txt") + "#1"),
      "Read the whole oversized file using the ordinary print path",
    );
    const [missing, binary, deleted, valid] = await Promise.allSettled([
      read("absent.txt"),
      read("binary.bin"),
      read("deleted.txt", "#2"),
      read("spacing.txt"),
    ]);
    assert.equal(missing.status, "rejected");
    assert.match(String(missing.reason), /unavailable|no such file/i);
    assert.equal(binary.status, "rejected");
    assert.match(String(binary.reason), /binary/i);
    assert.deepEqual(deleted, { status: "fulfilled", value: "" });
    assert.deepEqual(valid, { status: "fulfilled", value: expected[0] });

    const protections = await raw(["protect", "-o"]);
    const reader = path.basename(dir) + "-reader";
    const limited = Object.create(session);
    for (const name of ["query", "raw"])
      limited[name] = (at, args, options) =>
        session[name](at, ["-u", reader, ...args], options);
    const readerHistory = new history.constructor(limited);
    try {
      await raw(
        ["protect", "-i"],
        [
          protections.trimEnd(),
          "\tlist user " + reader + " * -//...",
          "\tlist user " + reader + " * " + depot("..."),
          "\tread user " + reader + " * " + depot("spacing.txt"),
          "\tread user " + reader + " * " + depot("empty.txt"),
          "",
        ].join("\n"),
      );
      const [denied, readable, empty] = await Promise.allSettled(
        ["deleted.txt", "spacing.txt", "empty.txt"].map((name) =>
          read(name, "#1", live.token, readerHistory),
        ),
      );
      assert.equal(denied.status, "rejected");
      assert.match(String(denied.reason), /permission/i);
      assert.deepEqual(readable, { status: "fulfilled", value: expected[0] });
      assert.deepEqual(empty, { status: "fulfilled", value: "" });
    } finally {
      readerHistory.dispose();
      await raw(["protect", "-i"], protections);
    }

    const cancelled = new v.CancellationTokenSource();
    try {
      const outcomes = Promise.allSettled([
        read("spacing.txt", "#1", cancelled.token),
        read("spacing.txt"),
        read("control.txt"),
      ]);
      cancelled.cancel();
      const [stopped, same, other] = await outcomes;
      assert.equal(stopped.status, "rejected");
      assert.deepEqual(same, { status: "fulfilled", value: expected[0] });
      assert.deepEqual(other, { status: "fulfilled", value: expected[1] });
    } finally {
      cancelled.dispose();
    }

    const created = await raw(
      ["change", "-i"],
      newChangeSpec(descriptions.shelf),
    );
    shelf = created.match(/Change (\d{7}) created/)[1];
    await raw(["edit", "-c", shelf, disk("spacing.txt")]);
    opened = true;
    fs.writeFileSync(disk("spacing.txt"), "first shelf\n");
    await raw(["shelve", "-c", shelf]);
    shelved = true;
    const version = "@=" + shelf;
    assert.equal(await read("spacing.txt", version), "first shelf\n");
    fs.writeFileSync(disk("spacing.txt"), "other shelf\n");
    await raw(["shelve", "-r", "-c", shelf]);
    assert.equal(await read("spacing.txt", version), "other shelf\n");
  } finally {
    session.query = original;
    session.raw = originalRaw;
    live.dispose();
    if (opened) await raw(["revert", "-c", shelf, disk("spacing.txt")]);
    if (shelved) await raw(["shelve", "-d", "-c", shelf]);
    if (shelf) await raw(["change", "-d", shelf]);
  }
};

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { isTerminalChangeMutation } = require("../src/terminalChange.ts");

test("recognizes mutations from direct commands and changelist forms", () => {
  for (const line of [
    "p4 change",
    "p4 change 123",
    "p4 changelist -d 123",
    "p4 -ztag -c work -p 'ssl:example:1666' -uuser change -s 123",
    "p4 -z tag -d '/workspace path' change -U person 123",
    '"/Applications/Perforce Tools/p4" change',
    '& "C:\\Program Files\\Perforce\\p4.exe" change',
    "p4 change -i < 'form file'",
    "p4 change -o | p4 change -i",
    "cat 'form|draft' | p4 change -i",
  ])
    assert.equal(isTerminalChangeMutation(line), true, line);
  assert.ok(
    isTerminalChangeMutation(
      "'/opt/tools/custom client' change",
      "/opt/tools/custom client",
    ),
  );
});

test("ignores queries, other commands and ambiguous shell syntax", () => {
  for (const line of [
    "",
    "p4",
    "p4 changes",
    "p4 changelists",
    "p4 describe -s 123",
    "p4 changelist -o",
    "p4 change -s -o 123 > form",
    "p4 change -so 123",
    "p4 -c change -o",
    "p4 -V change",
    "p4 --script change",
    "p4 help change",
    "p4 change --help",
    "echo p4 change",
    "echo 'p4 change'",
    "echo 'text | p4 change'",
    "notp4 change",
    "'unterminated | p4 change",
    "false && p4 change",
    "true || p4 change",
    "echo ignored # | p4 change",
    "echo ignored; p4 change",
    'echo "$(p4 change)"',
    "p4 change -o | cat",
    "p4 change -i <",
    "echo a\np4 change",
    "p4 change $FLAGS",
    "'p4''change'",
    "echo ignored \\| p4 change",
    "echo ignored ^| p4 change",
  ])
    assert.equal(isTerminalChangeMutation(line), false, line);
});

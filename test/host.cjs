const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const {
  runTests,
  downloadAndUnzipVSCode,
  resolveCliArgsFromVSCodeExecutablePath,
} = require("@vscode/test-electron");
const { fixture } = require("./fixture.cjs");
const { assertTestChange } = require("./changes.cjs");

async function main() {
  const f = fixture();
  try {
    const root = path.resolve(__dirname, "..");
    const executable =
      process.env.VSCODE_BIN || (await downloadAndUnzipVSCode("stable"));
    const profile = path.join(f.base, "profile"),
      extensions = path.join(f.base, "extensions");
    const args = [
      "--user-data-dir=" + profile,
      "--extensions-dir=" + extensions,
    ];
    const pkg = process.env.P4_WORKBENCH_VSIX;
    let dev = root;
    if (pkg) {
      const [cli, ...cliArgs] =
        resolveCliArgsFromVSCodeExecutablePath(executable);
      execFileSync(
        cli,
        [...cliArgs, ...args, "--install-extension", path.resolve(pkg)],
        { stdio: "inherit", env: process.env },
      );
      dev = path.join(f.base, "test-runner");
      fs.mkdirSync(dev);
      fs.writeFileSync(
        path.join(dev, "package.json"),
        JSON.stringify({
          name: "workbench-test-runner",
          publisher: "local",
          version: "0.0.0",
          engines: { vscode: "*" },
        }),
      );
    }
    const settings = path.join(profile, "User");
    fs.mkdirSync(settings, { recursive: true });
    fs.writeFileSync(
      path.join(settings, "settings.json"),
      JSON.stringify({
        "p4Workbench.executable": f.exe,
        "p4Workbench.changelistDescriptionRefreshInterval": 0,
        "workbench.startupEditor": "none",
        "window.restoreWindows": "none",
      }),
    );
    const sibling = path.join(f.base, "settings-sibling");
    fs.mkdirSync(sibling);
    const workspace = path.join(f.base, "test.code-workspace");
    fs.writeFileSync(
      workspace,
      JSON.stringify({ folders: [{ path: f.root }, { path: sibling }] }),
    );
    await runTests({
      vscodeExecutablePath: executable,
      extensionDevelopmentPath: dev,
      extensionTestsPath: path.join(__dirname, "suite.cjs"),
      launchArgs: [
        workspace,
        ...args,
        "--disable-gpu",
        "--disable-crash-reporter",
        "--skip-welcome",
        "--skip-release-notes",
      ],
      extensionTestsEnv: {
        ...f.env,
        P4_WORKBENCH_TEST_CL: f.cl,
        P4_WORKBENCH_TEST_FIRST_CL: f.firstCl,
        P4_WORKBENCH_TEST_SECOND_CL: f.secondCl,
        P4_WORKBENCH_TEST_FILE: f.file,
        P4_WORKBENCH_INSTALLED: pkg ? "yes" : "",
      },
    });
    assert.equal(
      f.p4(["-ztag", "-Mj", "changes", "-s", "shelved"]).trim().length > 0,
      true,
    );
    for (const line of f
      .p4(["-ztag", "-Mj", "changes", "-l"])
      .trim()
      .split("\n"))
      assertTestChange(JSON.parse(line));
  } finally {
    f.dispose();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});

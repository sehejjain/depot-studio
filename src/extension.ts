import * as v from "vscode";
import { compareFolders, folderDiff } from "./folders";
import { Session, revisionData, revisionUri } from "./session";
import { TimeLapse } from "./timeLapse";
import { Connection } from "./connection";
import { FileAutomation } from "./fileAutomation";
import { effectiveSettings, inspectSettings } from "./settings";
import { revertOpened } from "./revertOpened";
import { renameChangelist } from "./changelistActions";
import { History } from "./history";
import { Views, Item, searchChanges } from "./views";
import {
  review,
  sides,
  openChangeDiff,
  openFileDiff,
  type Mode,
} from "./review";
import { Actions, confirm } from "./actions";
import { FileSync } from "./sync";
import { FileHistory } from "./fileHistory";
import { ChangeEditor } from "./changeEditor";
import { Scm, openScmDiff } from "./scm";
import {
  defaultDescriptionInterval,
  DescriptionRefresh,
} from "./descriptionRefresh";
import { isTerminalChangeMutation } from "./terminalChange";
import { moveFiles } from "./moveFiles";
import { WorkspaceHub } from "./workspaceHub";
import { streamMap } from "./streams";
import { openIntegrationHistory } from "./integrations";
import { stageIntegration } from "./stageIntegration";
import { ReviewContext } from "./reviewContext";
import { localSpec, run, type Row } from "./p4";

export function activate(context: v.ExtensionContext) {
  const out = v.window.createOutputChannel("P4 Workbench");
  const s = new Session(context, out),
    h = new History(s),
    changeEditor = new ChangeEditor(s),
    actions = new Actions(s, changeEditor),
    scm = new Scm(s),
    workspaceHub = new WorkspaceHub(s),
    fileSync = new FileSync(s);
  const timeLapse = new TimeLapse(s, h);
  const fileHistory = new FileHistory(s, h);
  const reviewContext = new ReviewContext(s, h);
  const changes = new Views(s, "changes"),
    workspace = new Views(s, "workspace");
  const status = v.window.createStatusBarItem(v.StatusBarAlignment.Left, 30);
  const connection = new Connection(s, status);
  const descriptions = new DescriptionRefresh(
    async () => {
      const state = connection.state;
      if (
        !s.cwd ||
        state?.cwd !== s.cwd ||
        (state.mode !== "authenticated" && state.mode !== "unrestricted") ||
        !v.workspace.isTrusted ||
        !v.workspace.getWorkspaceFolder(v.Uri.file(s.cwd))
      )
        return;
      await changes.updatePendingDescriptions(
        s.connectionId,
        scm.refreshDescriptions(),
      );
    },
    (error) =>
      out.appendLine("Could not refresh changelist descriptions: " + error),
  );
  const configureDescriptions = () => {
    const scope = s.cwd ? v.Uri.file(s.cwd) : undefined;
    descriptions.configure(
      v.workspace
        .getConfiguration("p4Workbench", scope)
        .get(
          "changelistDescriptionRefreshInterval",
          defaultDescriptionInterval,
        ),
    );
  };
  let wasFocused = v.window.state.focused;
  const fileAutomation = new FileAutomation(s);
  const reg = (id: string, fn: (...args: any[]) => any) => {
    context.subscriptions.push(
      v.commands.registerCommand(
        "p4Workbench." + id,
        async (...args: any[]) => {
          try {
            return await fn(...args);
          } catch (e) {
            s.report(e);
          }
        },
      ),
    );
  };
  const changeTree = v.window.createTreeView("p4Workbench.changes", {
    treeDataProvider: changes,
    showCollapseAll: true,
  });
  context.subscriptions.push(
    changeTree,
    descriptions,
    changes.event,
    workspace.event,
    v.window.createTreeView("p4Workbench.workspace", {
      treeDataProvider: workspace,
      showCollapseAll: true,
    }),
    v.workspace.onDidChangeConfiguration((event) => {
      if (
        event.affectsConfiguration(
          "p4Workbench.changelistDescriptionRefreshInterval",
        )
      )
        configureDescriptions();
      if (event.affectsConfiguration("p4Workbench.changelistOrder"))
        void scm.refresh().catch((e) => s.report(e));
      if (event.affectsConfiguration("p4Workbench.showFileSyncStatus"))
        void fileSync.update();
      if (event.affectsConfiguration("p4Workbench.treePageSize")) {
        changes.clear();
        workspace.clear();
      }
    }),
    out,
    reviewContext,
    s.pages,
    changeEditor,
    fileHistory,
    h,
    s.changed,
    scm,
    workspaceHub,
    v.window.createTreeView("p4Workbench.lineOrigin", {
      treeDataProvider: {
        getTreeItem: (item: v.TreeItem) => item,
        getChildren: () => h.originItems(),
        onDidChangeTreeData: h.inspectEvent.event,
      },
    }),
    v.window.onDidChangeActiveTextEditor((e) => h.activeEditor(e)),
    v.languages.registerHoverProvider(
      [{ scheme: "file" }, { scheme: "p4-revision" }],
      h,
    ),
    fileSync,
    v.window.registerFileDecorationProvider(scm),
    connection,
    fileAutomation,
    s.connectionChanged,
    status,
    v.window.registerWebviewViewProvider(
      "p4Workbench.timeLapseView",
      timeLapse,
    ),
    v.workspace.registerTextDocumentContentProvider("p4-revision", h),
    v.workspace.registerTextDocumentContentProvider("p4-annotate", h),
  );
  if (v.workspace.registerTimelineProvider)
    context.subscriptions.push(
      v.workspace.registerTimelineProvider(
        "p4Workbench",
        "Perforce",
        ["file", "p4-revision", "p4-annotate"],
        h,
      ),
    );
  if (v.workspace.registerWorkspaceTimelineProvider)
    context.subscriptions.push(
      v.workspace.registerWorkspaceTimelineProvider("p4Workbench", "Perforce", {
        onDidChangeWorkspaceTimeline: s.changed.event,
        provideWorkspaceTimeline: (options, token) =>
          h.folderTimeline(
            (v.workspace.workspaceFolders ?? []).map((f) => f.uri),
            options,
            token,
          ),
      }),
    );
  context.subscriptions.push(
    s.changed.event(() => {
      if (s.cwd) {
        configureDescriptions();
        descriptions.fullRefreshStarted();
      }
      changes.clear();
      workspace.clear();
      workspaceHub.refresh();
      h.refresh();
      void scm.refresh().catch((e) => out.appendLine(String(e)));
      void fileSync.update();
      void v.commands.executeCommand(
        "setContext",
        "p4Workbench.connected",
        !!s.cwd,
      );
    }),
    v.window.onDidChangeWindowState(({ focused }) => {
      // VS Code also emits this event when activity changes in the focused window.
      if (focused === wasFocused) return;
      wasFocused = focused;
      if (focused) {
        connection.onWindowFocus();
        descriptions.request();
        void fileSync.update();
      }
    }),
    v.window.onDidEndTerminalShellExecution(({ execution, exitCode }) => {
      if (
        s.cwd &&
        exitCode === 0 &&
        isTerminalChangeMutation(execution.commandLine.value, s.exe)
      )
        descriptions.request();
    }),
    v.window.onDidChangeTextEditorSelection((e) => h.selection(e.textEditor)),
    v.window.onDidChangeTextEditorVisibleRanges(({ textEditor }) =>
      h.paintVisibleOrigins(textEditor),
    ),
    v.window.onDidChangeActiveTextEditor(
      (e) => void fileSync.update(e?.document.uri),
    ),
    v.window.onDidChangeVisibleTextEditors((editors) =>
      editors.forEach((e) => h.paint(e)),
    ),
    v.workspace.onDidChangeTextDocument((e) => {
      for (const editor of v.window.visibleTextEditors)
        if (editor.document === e.document) h.paint(editor);
    }),
    v.workspace.onDidCloseTextDocument((doc) => {
      h.forget(doc);
      actions.forget(doc);
    }),
    v.window.onDidChangeActiveTextEditor(
      (e) =>
        void v.commands.executeCommand(
          "setContext",
          "p4Workbench.editingSpec",
          actions.isForm(e?.document),
        ),
    ),
  );
  reg("settings", () =>
    v.commands.executeCommand(
      "workbench.action.openSettings",
      "@ext:sehejjain.p4-workbench",
    ),
  );
  reg("inspectSettings", (uri?: v.Uri) => inspectSettings(context, s.cwd, uri));
  reg("folders", () => compareFolders(s));
  reg("openWorkspaceHub", async () => {
    await v.commands.executeCommand("setContext", "p4Workbench.hubOpen", true);
    await v.commands.executeCommand("p4Workbench.workspaceHub.focus");
  });
  reg("refreshWorkspaceHub", () => workspaceHub.refresh());
  reg("connectionStatus", () => connection.open());
  reg("connect", async (dir?: string) => {
    const firstConnection = !context.workspaceState.get("directory");
    await s.connect(typeof dir === "string" ? dir : undefined);
    if (!s.cwd) return;
    await v.commands.executeCommand("workbench.view.scm");
    if (firstConnection)
      await v.commands.executeCommand("p4Workbench.fileHistory.focus", {
        preserveFocus: true,
      });
  });
  reg("refresh", async () => {
    if (!s.cwd) {
      await s.connect();
      return;
    }
    await s.connect(s.cwd);
  });
  reg("filterOwners", () => workspace.pickOwners());
  reg("pinReviewContext", (source?: Item | v.Uri) =>
    reviewContext.capture(source),
  );
  reg("showReviewContext", () => reviewContext.show());
  reg("copyReviewContext", () => reviewContext.copy());
  reg("clearReviewContext", () => reviewContext.clear());
  reg("newBranch", async () => {
    const cwd = await s.directory();
    if (cwd) return actions.newBranch(cwd);
  });
  reg("duplicateBranch", async (node: Item) => {
    const cwd = await s.directory();
    if (cwd && node?.kind === "branch")
      return actions.newBranch(cwd, node.value);
  });
  reg("stageIntegration", (node: Item) => {
    if (node?.integration)
      return stageIntegration(s, actions, node.integration);
  });
  reg("compareIntegration", async (targetOrItem: Item | Item["incoming"]) => {
    const file =
      targetOrItem instanceof Item ? targetOrItem.incoming : targetOrItem;
    if (!file || file.generation !== s.generation || file.cwd !== s.cwd)
      throw new Error("Refresh the branch preview and select a file.");
    const incoming = revisionUri(file.cwd, file.source, "#" + file.endFromRev);
    revisionData(incoming);
    revisionData(revisionUri(file.cwd, file.target, ""));
    const [target] = await s.query(file.cwd, ["files", file.target + "#head"]);
    if (!target?.rev && !["branch", "add", "move/add"].includes(file.action))
      throw new Error(
        "The target revision is unavailable. Refresh the branch preview.",
      );
    const base = target?.rev ? "#" + target.rev : "";
    const title =
      file.target +
      (base || " (new)") +
      " ↔ " +
      file.source +
      "#" +
      file.endFromRev;
    return v.commands.executeCommand(
      "vscode.diff",
      revisionUri(file.cwd, file.target, base),
      incoming,
      title,
    );
  });
  reg("more", (view: string, key: string) =>
    (view === "workspace" ? workspace : changes).more(key),
  );
  reg("detail", async (key: string, value: string) => {
    await v.window.showTextDocument(
      await v.workspace.openTextDocument({
        content: key + "\n\n" + value,
        language: "plaintext",
      }),
    );
  });
  const findChanges = () =>
    searchChanges(s, (id) => actions.unshelveSelected(id));
  type ShelfTarget =
    Item | v.SourceControlResourceGroup | v.SourceControlResourceState;
  const currentShelf = (target: ShelfTarget) => {
    const shelf =
      target instanceof Item ? target.shelf : scm.shelfTarget(target);
    if (!shelf || shelf.connectionId !== s.connectionId)
      throw new Error(
        "Refresh the changelist list and select the shelf again.",
      );
    return shelf;
  };
  reg("unshelveSelected", (target?: ShelfTarget) => {
    const shelf = target && currentShelf(target);
    return actions.unshelveSelected(shelf?.change, shelf?.depot);
  });
  reg("unshelve", (target?: ShelfTarget) =>
    actions.change("unshelve", target && currentShelf(target).change),
  );
  reg("renameChangelist", (group: v.SourceControlResourceGroup) =>
    renameChangelist(s, actions, scm.changeId(group)),
  );
  reg("revertChangelistFiles", (group: v.SourceControlResourceGroup) =>
    revertOpened(s, scm.changeId(group)),
  );
  reg("revertOpenedFile", (state: import("./moveFiles").OpenedResource) =>
    revertOpened(s, state?.p4Source?.change, state),
  );
  reg("review", async (cwd?: string, id?: string, mode?: Mode) => {
    if (!cwd || !id) {
      await findChanges();
      return;
    }
    return openChangeDiff(s, cwd, String(id), mode);
  });
  const targetChange = (target: Item | v.SourceControlResourceGroup) =>
    target instanceof Item
      ? {
          id: target.value,
          mode:
            target.kind === "change-shelved"
              ? ("shelved" as const)
              : ("submitted" as const),
        }
      : {
          id: scm.changeId(target),
          mode:
            target.resourceStates.length > 0 &&
            target.resourceStates.every(
              (file) => file.contextValue === "p4Shelved",
            )
              ? ("shelved" as const)
              : ("pending" as const),
        };
  reg("reviewDetails", (target: Item | v.SourceControlResourceGroup) => {
    const { id, mode } = targetChange(target);
    return review(s, s.cwd, id, mode);
  });
  reg("compareChange", (target: Item | v.SourceControlResourceGroup) => {
    const { id, mode } = targetChange(target);
    return openChangeDiff(s, s.cwd, id, mode);
  });
  reg("changeFileDiff", openFileDiff.bind(null, s));
  reg("shelfWorking", (target: Item | v.SourceControlResourceState) => {
    const args = target.command?.arguments;
    if (args)
      return openFileDiff(s, args[0], args[1], args[2], args[3], args[4], true);
  });
  reg("moveFiles", (...states) => moveFiles(s, actions, states));
  reg("submitDefault", (control?: v.SourceControl) =>
    scm.submitDefault(actions, control),
  );
  reg("search", findChanges);
  reg("map", () => streamMap(s, actions));
  reg("revisionDiff", (cwd: string, r: Row) => h.diff(cwd, r));
  reg("compare", (uri?: v.Uri) => h.compare(uri));
  reg("openScmDiff", openScmDiff);
  reg("diffHave", (arg?: v.Uri | v.SourceControlResourceState) => {
    if (
      arg &&
      "resourceUri" in arg &&
      arg.command?.command === "p4Workbench.openScmDiff"
    )
      return v.commands.executeCommand(
        arg.command.command,
        ...(arg.command.arguments ?? []),
      );
    return h.working(
      "have",
      arg && "resourceUri" in arg ? arg.resourceUri : arg,
    );
  });
  reg("diffHead", (uri?: v.Uri) => h.working("head", uri));
  const resourceUri = (target?: v.Uri | v.SourceControlResourceState) =>
    target && "resourceUri" in target ? target.resourceUri : target;
  reg("history", (target?: v.Uri | v.SourceControlResourceState) =>
    fileHistory.open(resourceUri(target)),
  );
  reg("moreFileHistory", () => fileHistory.more());
  reg("fileHistoryCompareWorking", (item: v.TreeItem) =>
    fileHistory.compareWorking(item),
  );
  reg("fileHistoryDetails", (item: v.TreeItem) => fileHistory.details(item));
  reg("fileTimeline", async (target?: v.Uri | v.SourceControlResourceState) => {
    const uri = resourceUri(target) ?? v.window.activeTextEditor?.document.uri;
    if (!uri) throw new Error("Select a Perforce file to open its timeline.");
    if (!s.cwd) await s.directory();
    if (s.cwd) return v.commands.executeCommand("files.openTimeline", uri);
  });
  reg("annotateLine", (target?: v.Uri | v.SourceControlResourceState) =>
    h.annotateMode(resourceUri(target), true),
  );
  reg("annotateFile", (target?: v.Uri | v.SourceControlResourceState) =>
    h.annotateMode(resourceUri(target), false),
  );
  reg("revealOrigin", async (arg?: Parameters<History["originTarget"]>[0]) => {
    const origin = await h.originTarget(arg);
    if (origin)
      return changes.revealSubmitted(changeTree, origin.cwd, origin.change);
  });
  reg("p4Annotate", (target?: v.Uri | v.SourceControlResourceState) =>
    h.toggleWorking(resourceUri(target), true),
  );
  reg("annotateOutput", (target?: v.Uri | v.SourceControlResourceState) =>
    h.rawAnnotation(resourceUri(target)),
  );
  reg("openWorking", (state: v.SourceControlResourceState) =>
    v.window.showTextDocument(state.resourceUri, { preview: true }),
  );
  reg("workingAnnotation", (target?: v.Uri | v.SourceControlResourceState) =>
    h.toggleWorking(resourceUri(target)),
  );
  reg("annotate", (uri?: v.Uri) => h.annotate(uri));
  reg("timeLapse", (uri?: v.Uri) => timeLapse.open(uri));
  reg("closeTimeLapse", () => timeLapse.close());
  reg("previous", () => timeLapse.step(-1));
  reg("next", () => timeLapse.step(1));
  reg("nextOriginBlock", () => h.nextBlock());
  reg("origin", (arg?: Parameters<History["origin"]>[0]) => h.origin(arg));
  reg("hideAnnotations", (target?: v.Uri | v.SourceControlResourceState) =>
    h.hideAnnotations(resourceUri(target)),
  );
  reg("copyDepot", async (uri?: v.Uri) => {
    const { depot, rev } = await h.file(uri);
    await v.env.clipboard.writeText(depot + (rev ? "#" + rev : ""));
  });
  reg("timelineReview", (timeline: v.TimelineItem) => {
    const args = timeline.command?.arguments;
    if (args) return openChangeDiff(s, args[0], args[1].change, "submitted");
  });
  reg("timelineAnnotate", (timeline: v.TimelineItem) => {
    if (timeline.resourceUri) return h.annotate(timeline.resourceUri);
  });
  reg("timelineCopy", (timeline: v.TimelineItem) => {
    const args = timeline.command?.arguments;
    if (args) return v.env.clipboard.writeText(String(args[1].change));
  });
  for (const id of [
    "edit",
    "add",
    "delete",
    "revert",
    "rename",
    "lock",
    "unlock",
    "reopen",
    "sync",
    "syncRevision",
    "fileInfo",
  ])
    reg(id, (uri?: v.Uri | { resourceUri: v.Uri }) =>
      actions.file(id, uri && "resourceUri" in uri ? uri.resourceUri : uri),
    );
  for (const id of [
    "newChange",
    "editChange",
    "deleteChange",
    "shelve",
    "replaceShelf",
    "deleteShelf",
    "submit",
  ])
    reg(id, (target?: Item | v.SourceControlResourceGroup) =>
      actions.change(
        id,
        target && id !== "newChange" ? targetChange(target).id : undefined,
      ),
    );
  reg("reconcileWorkspace", () =>
    actions.preview("reconcile", undefined, true),
  );
  for (const id of ["reconcile", "resolve", "syncPreview"] as const)
    reg(id, (uri?: v.Uri) =>
      actions.preview(id === "syncPreview" ? "sync" : id, uri),
    );
  reg("editSpec", async (node: Item) =>
    actions.spec(node.kind, node.value, await s.directory()),
  );
  reg("applySpec", () => actions.applySpec());
  reg("applyChangeSpec", (uri?: v.Uri) => changeEditor.apply(uri));
  reg("refreshChangeSpec", (uri?: v.Uri) => changeEditor.refresh(uri));
  reg("visualTool", async () => {
    const selectedFile = v.window.activeTextEditor?.document.uri;
    const cwd = await s.directory();
    if (!cwd) return;
    const tools = [
      { label: "Resolve conflicts", verb: "resolve", file: true },
      { label: "File revision graph", verb: "revisiongraph", file: true },
      { label: "Image or file time-lapse", verb: "timelapse", file: true },
      { label: "Request code review", verb: "reviewrequest", file: false },
      { label: "Update code review", verb: "reviewupdate", file: false },
      { label: "Workspace editor", verb: "client", file: false },
    ];
    const tool = await s.pages.pick(tools, {
      title: "Open in P4V",
      actionLabel: "Open",
    });
    if (!tool) return;
    let dir = cwd;
    const args = [tool.verb];
    if (tool.file) {
      if (!selectedFile) throw new Error("Open a workspace file first.");
      const uri = await s.currentFile(selectedFile);
      dir = await s.directoryFor(uri);
      args.push(localSpec(uri.fsPath));
    }
    if (tool.verb.startsWith("review")) {
      const cl = await actions.pickChange(cwd, tool.verb === "reviewrequest");
      if (!cl) return;
      if (cl !== "default") args.push("-c", cl);
    }
    if (tool.verb === "client") args.push(s.info.clientName);
    await run(
      v.workspace
        .getConfiguration("p4Workbench")
        .get<string>("visualExecutable") || "p4vc",
      s.validate(dir),
      args,
    );
  });
  reg("terminal", async () => {
    const cwd = await s.directory();
    if (cwd)
      v.window
        .createTerminal({ name: "Perforce · " + s.info.clientName, cwd })
        .show();
  });
  reg("log", () => out.show());
  reg("integrations", async (target?: v.Uri | Item) => {
    if (target instanceof Item && target.kind === "depotFile")
      return openIntegrationHistory(s, s.cwd, target.value);
    const { cwd, depot } = await h.file(
      target instanceof v.Uri ? target : undefined,
    );
    return openIntegrationHistory(s, cwd, depot);
  });
  reg("syncDepot", async (n: Item) => {
    const cwd = await s.directory();
    if (
      cwd &&
      n?.value?.startsWith("//") &&
      (await confirm("Sync this depot file to your workspace?", n.value))
    )
      await actions.perform(cwd, ["sync", n.value], "Sync file");
  });
  reg("depotHistory", async (n: Item) => {
    const cwd = await s.directory();
    if (!cwd) return;
    return fileHistory.openDepot(cwd, n.value);
  });
  reg("revertUnchanged", async () => {
    const cwd = await s.directory();
    if (!cwd) return;
    const scope = "//" + s.info.clientName + "/...";
    const result = await s.raw(cwd, ["revert", "-n", "-a", scope]);
    if (await confirm("Revert unchanged opened files?", result))
      await actions.perform(cwd, ["revert", "-a", scope], "Revert unchanged");
  });
  reg("jobLink", async (n: Item) => {
    const cwd = await s.directory();
    if (!cwd) return;
    const id = await actions.pickChange(cwd);
    if (
      id &&
      (await confirm(
        "Link " + n.value + " to #" + id + "?",
        "Updates the job fix association.",
      ))
    )
      await actions.perform(cwd, ["fix", "-c", id, n.value], "Link job");
  });
  reg("openedBy", async (uri?: v.Uri) => {
    const local = await s.currentFile(uri);
    const cwd = await s.directoryFor(local);
    const rows = await s.query(cwd, ["opened", "-a", localSpec(local.fsPath)]);
    void v.window.showInformationMessage(
      rows
        .filter((r) => r.user)
        .map(
          (r) =>
            r.user +
            "@" +
            r.client +
            " · " +
            r.action +
            (r.locked !== undefined ? " · locked" : ""),
        )
        .join("\n") || "No one has this file open.",
    );
  });
  const startup = connection
    .discover()
    .catch((error) => out.appendLine(String(error)));
  return {
    session: s,
    connection,
    startup,
    fileAutomation,
    settingsFor: (resource: v.Uri) =>
      effectiveSettings(
        context.extension.packageJSON.contributes.configuration,
        resource,
      ),
    fileSync,
    history: h,
    changeEditor,
    fileHistory,
    timeLapse,
    changes,
    changeTree,
    workspace,
    workspaceHub,
    actions,
    revertOpened: revertOpened.bind(null, s),
    stageIntegration: stageIntegration.bind(null, s, actions),
    scm,
    openReview: review.bind(null, s),
    reviewSides: sides.bind(null, s),
    folderDiff: folderDiff.bind(null, s),
  };
}

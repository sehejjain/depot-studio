# Depot Studio

Depot Studio brings Perforce file history, code review, and workspace operations into VS Code. Select a line to trace its originating changelist, inspect a teammate’s shelf before unshelving it, or compare whole folders in a single editor.

## Install and connect

1. Download the VSIX from [GitHub Releases](https://github.com/sehejjain/depot-studio/releases/latest). Run **Extensions: Install from VSIX…** in VS Code and select the file.
2. Use VS Code 1.146 or later. Install the [P4 command-line client](https://www.perforce.com/downloads/helix-command-line-client-p4) on the machine running the extension host. In a terminal inside your workspace, check that `p4 info` reports the intended user, client and client root. Use `p4 login` if your server requires a ticket.
3. Open that folder in VS Code. Open **Source Control** and select **Connect Perforce Workspace** or run **Depot Studio: Connect or Switch Workspace** from the Command Palette. If VS Code cannot find the executable, set **Depot Studio › Executable** to its full path in User Settings.

The extension uses the P4 configuration and tickets available in the command’s working directory. File commands use the selected file’s directory. The sidebar uses the connection you select. In a multi-root workspace, **Connect or Switch Workspace** changes the sidebar connection. Commands run in trusted workspaces.

## Trace a change

- **Explorer → Timeline** shows Perforce revisions alongside other history sources. Select a revision to diff it with its predecessor. The context menu opens the changelist, annotates the revision, or copies its change number. Folder and pinned workspace timelines show submitted changelists.
- Click the person icon in the editor toolbar for **P4 Annotate: Toggle Current Line**. The selected line shows its author and originating changelist. New or edited lines show *Working copy*. **P4 Annotate: Show Command Output** opens the native `p4 annotate -u` output for the synced revision in a read-only editor.
- **Toggle Working File Annotations** shows the original author and CL beside each matched line. The mapping follows unsaved edits. A line without an attributable match displays *Working copy*. **Review Selected Line’s Origin** opens the originating change.
- **Time-Lapse: Choose Annotated Revision** opens an immutable snapshot. The editor toolbar steps backward and forward through revisions. The gutter follows integration history and exposes the originating depot path on hover.
- **Compare Two Revisions**, **Compare Working File with Synced Revision**, and **Compare Working File with Head** open the native diff editor. **Show File Integration History** lists branch and merge records.
- **Compare Folders** accepts any pairing of local and depot directories. It matches relative paths and opens added, edited and deleted text files in the native multi-file diff editor. Each side supports up to 2,000 files. Binary files and files over 8 MiB are omitted from text comparison and reported. Local traversal skips symbolic links, Git metadata and Perforce server metadata.

## Review and submit

Open **Source Control** and select the Perforce repository. Each pending changelist has a group, including empty numbered changes. File badges show edits (M), adds (A), deletes (D), and moves (R). Select a file to see its diff, or hover it to open the working copy or move it to another changelist. The group menu includes **Open Changelist Diff**, **Submit Changelist**, and shelving actions for numbered changes. Use the repository menu to create a changelist or preview offline work.

When the default changelist contains files, type a description in the Perforce Source Control input and press **Ctrl+Enter** (**Cmd+Enter** on macOS) to submit the default changelist. Confirm the file list before submission. Numbered changelists use their own descriptions.

**Perforce History** shows recent submitted changelists. Expand **Shelved** to browse shelves. Expand a changelist to see its files in the sidebar. A file opens its native diff. On a shelved file, **Compare Shelf with Working File** compares against your workspace. **Find Changelists** searches by author, depot path or number and opens the native multi-file diff.

Choose **Open Changelist Details** from a changelist’s context menu for the full description, linked jobs, filterable file table or review URL. Set **Code Review URL** to copy links to your team’s P4 Code Review server.

## Manage a workspace

- The status bar shows the active file’s synced revision and the depot head. Select it to preview incoming revisions for that file. The cloud-download button in Source Control previews the connected client, with counts for adds, updates, and removals. Select the files to sync and confirm. Each preview lists up to 500 files and applies the displayed revisions or removals.
- Browse the active client’s owner, root, stream and view mappings. Expand **Mapped files** to see synced, out-of-date and unsynced files. **Depots** browses the server independently of the client view.
- Browse workspaces, streams, branch mappings, jobs and labels. Open a specification in the text editor to use VS Code’s find and replace, then run **Apply Edited Specification**. A concurrent form edit requires reopening the form. Link jobs from the Jobs tree.
- Use **Open Stream Map** for a searchable parent–child diagram. Select a stream to inspect its specification, switch the active client, or preview a merge into the current stream.
- Check out, add, rename opened files, mark for delete, lock, unlock and revert. Inspect who has a file open and whether it is locked. Sync a selected revision or preview workspace sync, reconcile and resolve operations. The preview lets you select affected files.
- **Open in P4V** uses the optional `p4vc` executable for graphical conflict resolution, image time-lapse, file revision graphs and creating or updating a code review. **Open Perforce Workspace Terminal** opens a terminal in the selected connection directory for additional P4 commands.

Depot Studio has no telemetry or hosted service. Revision text and changelist metadata are read through the configured P4 client. Publishing a changelist or shelf sends the selected work to your Perforce server.

## Development

Use Node.js 24 or later.

```sh
npm ci
npm test
npm run package
```

Press F5 to launch an Extension Development Host. To run the integration suite, put `p4` and `p4d` on PATH, or set `P4_BIN` and `P4D_BIN` to their executable paths. Run `npm run test:integration`. The suite builds a disposable server and client, seeds submitted and shelved revisions, and exercises the extension in an isolated VS Code profile. Set `VSCODE_BIN` to use an existing VS Code executable. Set `STUDIO_VSIX` to test an installed package.

## Credits

Matt Crouch’s [Perforce for VS Code](https://github.com/mjcrouch/vscode-perforce), which continued Stef Levesque’s original extension, inspired this project. Depot Studio is an independent implementation. The [P4V release notes](https://help.perforce.com/helix-core/release-notes/current/p4vnotes.txt) and [P4 command reference](https://help.perforce.com/helix-core/server-apps/cmdref/current/Content/CmdRef/commands.html) inform the workflows.

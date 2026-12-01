# Depot Studio

Depot Studio brings Perforce file history, code review, and workspace operations into VS Code. Select a line to trace its originating changelist, inspect a teammate’s shelf before unshelving it, or compare whole folders in a single editor.

## Install and connect

1. Download the VSIX from [GitHub Releases](https://github.com/sehejjain/depot-studio/releases/latest). Run **Extensions: Install from VSIX…** in VS Code and select the file.
2. Use VS Code 1.146 or later. Install the [P4 command-line client](https://www.perforce.com/downloads/helix-command-line-client-p4) on the machine running the extension host. In a terminal inside your workspace, check that `p4 info` reports the intended user, client and client root. Use `p4 login` if your server requires a ticket.
3. Open that folder in VS Code. Open **Source Control** and select **Connect Perforce Workspace** or run **Depot Studio: Connect or Switch Workspace** from the Command Palette. If VS Code cannot find the executable, set **Depot Studio › Executable** to its full path in User Settings.

The extension uses the P4 configuration and tickets available in the command’s working directory. File commands use the selected file’s directory. The sidebar uses the connection you select. In a multi-root workspace, **Connect or Switch Workspace** changes the sidebar connection. Commands run in trusted workspaces.

## Trace a change

- **P4 Annotate** (person icon in the editor) groups consecutive lines by their originating changelist and author. Hover a line to see its submit description when available, timestamp, depot source and a link to review the change. New or edited lines show *Working copy*. The current-line-only mode and native `p4 annotate -u` output are available from the Command Palette.
- **Open Perforce File Timeline** (history icon in the editor) opens VS Code’s **Explorer → Timeline** for the working file or a depot snapshot. Select a revision to diff it with its predecessor, or use **Annotate Revision** on the row. Folder and workspace timelines show submitted changelists.
- **Open Perforce Time-Lapse** opens a revision slider in Source Control alongside the annotated editor. Move the slider or use its arrows to step through revisions. The editor follows an unchanged selected line across insertions or deletions. Select the submit description to review that changelist.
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
- **Client workspaces** and **Branch mappings** default to the connected Perforce user. Use the filter on either heading and choose **All owners** to browse shared catalogs. The choice is saved for this VS Code workspace. Streams, jobs and labels remain independently browsable. Open a specification in the text editor to use VS Code’s find and replace, then run **Apply Edited Specification**. A concurrent form edit requires reopening the form. Link jobs from the Jobs tree.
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

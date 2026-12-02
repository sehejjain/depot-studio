import type * as v from "vscode";
import type { Row } from "./p4";
import { lineMap } from "./lineMap";

export function workingOriginRows(document: v.TextDocument, base: Row[]) {
  const text = Array.from(
    { length: document.lineCount },
    (_, i) => document.lineAt(i).text,
  );
  const map = lineMap(
    base.map((row) => row.data.replace(/\r?\n$/, "")),
    text,
  );
  if (text.at(-1) === "") map.pop();
  return Array.from(map, (i) => (i === undefined ? undefined : base[i]));
}

export function selectedOrigins(
  selections: readonly v.Selection[],
  rows: Array<Row | undefined>,
  headerLines = 0,
) {
  const spans = selections
    .map(({ start, end, isEmpty }) => ({
      first: Math.max(0, start.line - headerLines),
      last: Math.min(
        rows.length - 1,
        end.line - headerLines - Number(!isEmpty && end.character === 0),
      ),
    }))
    .sort((a, b) => a.first - b.first);
  const origins: Array<{
    firstLine: number;
    lastLine: number;
    origin: "submitted" | "workingCopy";
    change?: string;
  }> = [];
  let previous = -1,
    selectedLines = 0,
    includedLines = 0;
  for (const span of spans) {
    const first = Math.max(previous + 1, span.first);
    if (span.last < first) continue;
    selectedLines += span.last - first + 1;
    previous = span.last;
    for (
      let i = first;
      i <= span.last && includedLines < 100;
      i++, includedLines++
    ) {
      const change = rows[i]?.lower;
      const block = origins.at(-1);
      if (block && block.lastLine === i && block.change === change)
        block.lastLine++;
      else
        origins.push(
          change
            ? { firstLine: i + 1, lastLine: i + 1, origin: "submitted", change }
            : { firstLine: i + 1, lastLine: i + 1, origin: "workingCopy" },
        );
    }
  }
  if (!selectedLines)
    throw new Error("Select a file-content line to pin its Perforce origin.");
  return {
    selectedLines,
    includedLines,
    truncated: selectedLines > includedLines,
    origins,
  };
}

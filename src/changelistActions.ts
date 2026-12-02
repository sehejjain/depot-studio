import type { Actions } from "./actions";
import type { Session } from "./session";

const subjectLine =
  /^(Description:[ \t]*\r?\n(?:[ \t]*\r?\n)*[ \t]+)(\S[^\r\n]*)/m;

export async function renameChangelist(
  s: Session,
  actions: Actions,
  id: string,
) {
  if (!/^[1-9]\d*$/.test(id))
    throw new Error("Choose a numbered pending changelist to rename.");
  const { cwd, info, generation } = s;
  const form = await s.raw(cwd, ["change", "-o", id]);
  if (
    /^Change:[ \t]*(\S+)[ \t]*\r?$/m.exec(form)?.[1] !== id ||
    !/^Status:[ \t]*pending[ \t]*\r?$/m.test(form) ||
    /^User:[ \t]*(\S+)[ \t]*\r?$/m.exec(form)?.[1] !== info.userName ||
    /^Client:[ \t]*(\S+)[ \t]*\r?$/m.exec(form)?.[1] !== info.clientName
  )
    throw new Error(
      "Choose a pending changelist owned by you in this workspace.",
    );
  const subject = subjectLine.exec(form)?.[2];
  if (!subject) throw new Error("The changelist description has no subject.");
  const title = await s.pages.input({
    title: "Rename changelist #" + id,
    prompt: "Edit the first line of the changelist description.",
    actionLabel: "Rename",
    value: subject,
    validateInput: (value) =>
      value.trim() ? undefined : "Enter a changelist subject.",
  });
  if (title === undefined || title === subject) return;
  if (!title.trim() || /[\r\n\0]/.test(title))
    throw new Error("Enter a single-line changelist subject.");

  const [currentForm, [current]] = await Promise.all([
    s.raw(cwd, ["change", "-o", id]),
    s.query(cwd, ["info"]),
  ]);
  if (
    s.generation !== generation ||
    !current ||
    [
      "serverAddress",
      "serverID",
      "serverRoot",
      "clientName",
      "clientRoot",
      "clientStream",
      "userName",
    ].some((key) => current[key] !== info[key]) ||
    currentForm !== form
  )
    throw new Error(
      "The changelist or workspace changed. Reopen Rename Changelist.",
    );

  await actions.perform(
    cwd,
    ["change", "-i"],
    "Rename changelist #" + id,
    form.replace(subjectLine, (_, prefix: string) => prefix + title.trim()),
  );
}

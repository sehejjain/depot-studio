// Recognize a direct invocation or the final stage of a simple pipeline.
// Shell aliases, substitutions, command lists, and multiline input are left to
// the normal workspace refresh. Never evaluate or retain the terminal text.
function finalCommand(line: string) {
  const words: string[] = [];
  const tokens =
    /[ \t]+|"[^"$`]*"|'[^']*'|\|\||&&|<<|>>|[|&<>]|[^\s"'|&<>;$`()#]+/gy;
  let redirect = false;
  let invoked = false;
  for (let i = 0; i < line.length; i = tokens.lastIndex) {
    const match = tokens.exec(line);
    if (!match) return;
    const token = match[0];
    // A quoted segment joined to another word needs shell-specific decoding.
    if (
      i &&
      (/^["']/.test(token) || /["']/.test(line[i - 1])) &&
      !/[\s|&<>]/.test(token[0]) &&
      !/[\s|&<>]/.test(line[i - 1])
    )
      return;
    if (/^[ \t]/.test(token)) continue;
    if (token === "|" && words.length && !redirect) {
      words.length = 0;
      invoked = false;
    } else if (token === "&" && !words.length && !invoked && !redirect) {
      invoked = true; // PowerShell call operator before a quoted executable.
    } else if (["<", ">", ">>"].includes(token) && words.length && !redirect) {
      redirect = true;
    } else if (/^[|&<>]/.test(token)) {
      return;
    } else if (redirect) {
      redirect = false;
    } else {
      words.push(/^["']/.test(token) ? token.slice(1, -1) : token);
    }
  }
  if (!redirect) return words;
}

export function isTerminalChangeMutation(
  commandLine: string,
  executable = "p4",
): boolean {
  if (
    commandLine.length > 8192 ||
    /[\r\n\0]|[\\^]["'|&<>;#$]/.test(commandLine)
  )
    return false;
  const args = finalCommand(commandLine);
  if (!args?.length) return false;
  const binary = args[0];
  const basename = binary.split(/[\\/]/).at(-1);
  if (binary !== executable && !/^p4(?:\.exe)?$/i.test(basename ?? ""))
    return false;
  let i = 1;
  while (i < args.length && args[i].startsWith("-")) {
    const flag = args[i++];
    if (["-s", "-G", "-Mj", "-ztag", "-I", "-q"].includes(flag)) continue;
    if (!/^-[bcCdHLpPQruxvz]/.test(flag)) return false;
    if (flag.length === 2) i++;
  }
  if (args[i] !== "change" && args[i] !== "changelist") return false;
  return !args
    .slice(i + 1)
    .some(
      (arg) =>
        /^-[a-zA-Z]*o[a-zA-Z]*$/.test(arg) ||
        arg === "--help" ||
        arg === "-h" ||
        arg === "-?",
    );
}

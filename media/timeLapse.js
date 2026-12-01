const vscode = acquireVsCodeApi();
const slider = document.getElementById("revision");
const number = document.getElementById("number");
const older = document.getElementById("older");
const newer = document.getElementById("newer");
const change = document.getElementById("change");
function label() {
  const rev = slider.valueAsNumber;
  number.textContent = "rev " + rev + " / " + slider.max;
  slider.setAttribute(
    "aria-valuetext",
    "Revision " + rev + " of " + slider.max,
  );
  older.disabled = rev <= 1;
  newer.disabled = rev >= Number(slider.max);
}
function select() {
  label();
  change.disabled = true;
  vscode.postMessage({ type: "select", rev: slider.valueAsNumber });
}
slider.addEventListener("input", label);
slider.addEventListener("change", select);
older.addEventListener("click", () => {
  slider.stepDown();
  select();
});
newer.addEventListener("click", () => {
  slider.stepUp();
  select();
});
change.addEventListener("click", () => {
  vscode.postMessage({ type: "review" });
});
window.addEventListener("message", ({ data }) => {
  change.disabled = false;
  document.getElementById("file").textContent = data.file;
  document.getElementById("file").title = data.depot;
  slider.max = String(data.head);
  slider.value = String(data.rev);
  slider.disabled = data.head === 1;
  change.textContent = data.subject;
  document.getElementById("metadata").textContent =
    "#" +
    data.change +
    " · " +
    data.user +
    " · " +
    data.date +
    " · " +
    data.action;
  label();
});
vscode.postMessage({ type: "ready" });

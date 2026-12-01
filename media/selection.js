const vscode = acquireVsCodeApi();
const state = vscode.getState() ?? {};
const form = document.getElementById("form");
const fields = document.getElementById("fields");
const apply = document.getElementById("apply");
const error = document.getElementById("error");
let field;
let submit;

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function save(updates) {
  Object.assign(state, updates);
  vscode.setState(state);
}

function fieldLabel(text, id) {
  const label = element("label", text, "field-label");
  label.htmlFor = id;
  return label;
}

function accept(value) {
  vscode.postMessage({ type: "submit", value });
}

function inputPage(page) {
  field = element(page.multiline ? "textarea" : "input");
  field.id = "value";
  if (!page.multiline) field.type = page.password ? "password" : "text";
  field.autocomplete = "off";
  field.placeholder = page.placeholder ?? "";
  field.value = state.value ?? page.value ?? "";
  field.setAttribute("aria-describedby", "error");
  fields.append(fieldLabel(page.prompt ?? page.title, field.id), field);
  apply.hidden = false;
  field.addEventListener("input", () => {
    error.textContent = "";
    field.removeAttribute("aria-invalid");
    if (!page.password) save({ value: field.value });
  });
  submit = () => accept(field.value);
}

function pickPage(page) {
  if (page.prompt) fields.append(element("p", page.prompt));
  field = element("input");
  field.type = "search";
  field.id = "filter";
  field.placeholder = page.placeholder ?? "";
  field.value = state.filter ?? "";
  fields.append(fieldLabel("Filter", field.id), field);
  const toolbar = element("div", undefined, "list-tools");
  const all = element("input");
  all.type = "checkbox";
  all.id = "all-shown";
  if (page.multiple) {
    const label = element("label", "Select all shown");
    label.htmlFor = all.id;
    label.prepend(all);
    toolbar.append(label);
    apply.hidden = false;
  }
  const status = element("output");
  status.setAttribute("aria-live", "polite");
  toolbar.append(status);
  const list = element("ul");
  list.setAttribute("aria-labelledby", "title");
  fields.append(toolbar, list);

  const selected = new Set(
    state.selected ?? page.items.flatMap((item, i) => (item.picked ? [i] : [])),
  );
  const expanded = new Set(state.expanded ?? []);
  const rows = page.items.map((item, index) => {
    const entry = element("li");
    const row = element(page.multiple ? "label" : "button", undefined, "row");
    let control;
    if (page.multiple) {
      control = element("input");
      control.type = "checkbox";
      control.checked = selected.has(index);
      row.prepend(control);
      control.addEventListener("change", () => {
        if (control.checked) selected.add(index);
        else selected.delete(index);
        save({ selected: [...selected] });
        update();
      });
    } else {
      control = row;
      control.type = "button";
      control.addEventListener("click", () => accept([index]));
    }
    control.id = "choice-" + index;
    if (page.multiple) row.htmlFor = control.id;
    const text = element("span", undefined, "row-text");
    text.append(element("strong", item.label));
    if (item.description)
      text.append(element("span", item.description, "metadata"));
    row.append(text);
    entry.append(row);
    if (
      item.detail &&
      item.detail !== item.description &&
      item.detail !== item.label
    ) {
      if (item.detail.length > 120 || item.detail.trim().includes("\n")) {
        const details = element("details");
        const summary = element("summary", "Full description");
        summary.id = "details-" + index;
        details.open = expanded.has(index);
        details.append(summary, element("p", item.detail.trim()));
        function storeExpanded(open) {
          if (open) expanded.add(index);
          else expanded.delete(index);
          save({ expanded: [...expanded] });
        }
        // The browser can hide a webview before dispatching the queued details toggle event.
        summary.addEventListener("click", () => storeExpanded(!details.open));
        details.addEventListener("toggle", () => storeExpanded(details.open));
        entry.append(details);
      } else {
        text.append(element("span", item.detail, "metadata"));
      }
    }
    list.append(entry);
    return {
      entry,
      control,
      index,
      search: [item.label, item.description, item.detail]
        .join(" ")
        .toLowerCase(),
    };
  });

  let visible = [];
  function update() {
    const words = field.value.trim().toLowerCase().split(/\s+/);
    visible = rows.filter((row) => {
      row.entry.hidden = !words.every((word) => row.search.includes(word));
      return !row.entry.hidden;
    });
    const checked = visible.filter((row) => selected.has(row.index)).length;
    all.disabled = !visible.length;
    all.checked = visible.length > 0 && checked === visible.length;
    all.indeterminate = checked > 0 && checked < visible.length;
    const count = visible.length
      ? visible.length + (visible.length === 1 ? " result" : " results")
      : "No results";
    status.textContent =
      count + (page.multiple ? " · " + selected.size + " selected" : "");
    apply.disabled = !selected.size;
  }
  all.addEventListener("change", () => {
    for (const row of visible) {
      row.control.checked = all.checked;
      if (all.checked) selected.add(row.index);
      else selected.delete(row.index);
    }
    save({ selected: [...selected] });
    update();
  });
  field.addEventListener("input", () => {
    save({ filter: field.value });
    update();
  });
  form.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && event.target === field) {
      event.preventDefault();
      const first = visible[0]?.control;
      if (page.multiple) first?.focus();
      else first?.click();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const current = visible.findIndex((row) => row.control === event.target);
      if (event.target !== field && current < 0) return;
      event.preventDefault();
      const next = event.key === "ArrowDown" ? current + 1 : current - 1;
      if (next < 0) field.focus();
      else visible[Math.min(next, visible.length - 1)]?.control.focus();
    }
  });
  submit = () => {
    if (page.multiple && selected.size)
      accept([...selected].sort((a, b) => a - b));
  };
  update();
}

form.addEventListener("submit", (event) => {
  event.preventDefault();
  submit?.();
});
document
  .getElementById("cancel")
  .addEventListener("click", () => vscode.postMessage({ type: "cancel" }));
document.addEventListener("focusin", (event) =>
  save({ focus: event.target.id }),
);
window.addEventListener("scroll", () => save({ scroll: window.scrollY }), {
  passive: true,
});
window.addEventListener("message", ({ data }) => {
  if (data?.type === "invalid") {
    error.textContent = data.error;
    if (field?.id === "value") field.setAttribute("aria-invalid", "true");
    if (document.hasFocus()) field?.focus();
    return;
  }
  if (data?.type !== "page" || field) return;
  const page = data.page;
  document.title = page.title;
  document.getElementById("title").textContent = page.title;
  apply.textContent = page.action;
  if (page.kind === "pick") pickPage(page);
  else inputPage(page);
  if (document.hasFocus())
    (document.getElementById(state.focus) ?? field).focus({
      preventScroll: true,
    });
  if (state.scroll) window.scrollTo(0, state.scroll);
});
vscode.postMessage({ type: "ready" });

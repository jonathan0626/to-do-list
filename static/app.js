"use strict";

const byId = id => document.getElementById(id);
const addForm = byId("task-form");
const list = byId("tasks");
const sort = byId("sort-tasks");
const editor = byId("editor");
const deletion = byId("deletion");
const filters = [...document.querySelectorAll("[data-filter]")];
const priorities = { high: 0, medium: 1, low: 2 };
let filter = "all";
let tasks = [];
let busy = false;

// Task dates are local calendar days. Parsing an ISO date as UTC can move the label back a day.
function dayKey(date) {
  const pad = n => String(n).padStart(2, "0");
  return [date.getFullYear(), pad(date.getMonth() + 1), pad(date.getDate())].join("-");
}

function labelDate(node, task, today, tomorrow) {
  const date = new Date(task.date + "T12:00:00");
  const options = { month: "short", day: "numeric" };
  if (task.date.slice(0, 4) !== today.slice(0, 4)) options.year = "numeric";
  node.dateTime = task.date;
  node.title = task.date;
  node.textContent = task.date === today ? "Today" :
    task.date === tomorrow ? "Tomorrow" : date.toLocaleDateString("en-US", options);
  if (!task.completed && task.date < today) {
    node.className = "overdue";
    node.setAttribute("aria-label", "Overdue, " + task.date);
  }
}

function taskRow(task, today, tomorrow) {
  const row = byId("row").content.firstElementChild.cloneNode(true);
  row.dataset.id = task.id;
  row.classList.toggle("done", task.completed);
  row.querySelector(".task-text").textContent = task.text;
  const level = row.querySelector(".priority");
  level.append(task.priority);
  level.dataset.level = task.priority;
  labelDate(row.querySelector("time"), task, today, tomorrow);
  for (const button of row.querySelectorAll("button")) {
    const action = button.dataset.action;
    const verb = action === "toggle" ? (task.completed ? "Reopen" : "Complete") :
      action === "edit" ? "Edit" : "Delete";
    button.setAttribute("aria-label", verb + " " + task.text);
    button.title = verb;
  }
  return row;
}

function render() {
  const now = new Date();
  const today = dayKey(now);
  byId("today").dateTime = today;
  byId("today").textContent = now.toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric" });
  now.setDate(now.getDate() + 1);
  const tomorrow = dayKey(now);
  const completed = tasks.filter(task => task.completed).length;
  const counts = { open: tasks.length - completed, completed, all: tasks.length };
  for (const button of filters) {
    const value = button.dataset.filter;
    button.setAttribute("aria-pressed", String(filter === value));
    button.querySelector("span").textContent = counts[value];
  }
  byId("summary").textContent = completed + " of " + counts.all + " done";
  const meter = document.querySelector("progress");
  meter.max = Math.max(1, counts.all);
  meter.value = completed;

  const visible = tasks.filter(task => filter === "all" || task.completed === (filter === "completed"));
  visible.sort((a, b) =>
    (sort.value === "priority" ? priorities[a.priority] - priorities[b.priority] : 0) ||
    a.date.localeCompare(b.date) || a.id - b.id);
  list.replaceChildren(...visible.map(task => taskRow(task, today, tomorrow)));
  const empty = byId("empty");
  empty.hidden = visible.length !== 0;
  empty.textContent = !tasks.length ? "Add your first task above." :
    filter === "open" ? "All caught up." : "Completed tasks will appear here.";
}

// Serialize mutations because each response contains a full snapshot.
async function request(method, path, { body, dialog, etag } = {}) {
  if (busy) return false;
  busy = true;
  const error = dialog ? dialog.querySelector(".error") : document.querySelector("main .error");
  error.hidden = true;
  byId("refresh").hidden = true;
  const buttons = document.querySelectorAll("form button, #tasks button");
  buttons.forEach(button => { button.disabled = true; });
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const response = await fetch(path, {
      method, signal: controller.signal,
      headers: {
        ...(body && { "Content-Type": "application/json" }),
        ...(etag && { "If-Match": '"' + etag + '"' }),
      },
      body: JSON.stringify(body),
    });
    const data = await response.json();
    if (dialog && (response.status === 412 || response.status === 404)) {
      dialog.addEventListener("close", load, { once: true });
      throw new Error("This task changed or was deleted elsewhere. Cancel to load the latest list.");
    }
    if (!response.ok || !Array.isArray(data.tasks)) {
      throw new Error(data.error || "The list could not be updated.");
    }
    tasks = data.tasks;
    return true;
  } catch (err) {
    error.textContent = err.name === "AbortError" || err instanceof TypeError || err instanceof SyntaxError
      ? "Connection interrupted. Reload the list before trying again." : err.message;
    error.hidden = false;
    byId("refresh").hidden = false;
    if (!tasks.length) byId("empty").hidden = true;
    return false;
  } finally {
    clearTimeout(timeout);
    buttons.forEach(button => { button.disabled = false; });
    busy = false;
  }
}

async function load() {
  if (await request("GET", "/tasks")) render();
}

for (const button of filters) {
  button.onclick = () => {
    filter = button.dataset.filter;
    render();
  };
}
sort.onchange = render;
byId("refresh").onclick = load;
addForm.elements.date.value = dayKey(new Date());
addForm.onsubmit = async event => {
  event.preventDefault();
  const fields = Object.fromEntries(new FormData(addForm));
  if (!await request("POST", "/tasks", { body: fields })) return;
  // Keep anything the user has typed while a slow request was in flight.
  if (addForm.elements.text.value === fields.text) addForm.elements.text.value = "";
  if (filter === "completed") filter = "open";
  render();
  addForm.elements.text.focus();
};

function resume(id, action) {
  render();
  const target = list.querySelector(`[data-id="${id}"] [data-action="${action}"]`);
  (target || filters.find(button => button.dataset.filter === filter)).focus({ preventScroll: true });
}

list.onclick = async event => {
  const button = event.target.closest("[data-action]");
  if (!button || busy) return;
  const task = tasks.find(item => item.id === Number(button.closest("li").dataset.id));
  if (!task) return;
  const action = button.dataset.action;
  if (action === "toggle") {
    const body = { completed: !task.completed };
    if (await request("PUT", "/tasks/" + task.id, { body, etag: task.etag })) {
      resume(task.id, action);
    }
    return;
  }
  const dialog = action === "edit" ? editor : deletion;
  if (dialog === editor) {
    const fields = editor.querySelector("form").elements;
    for (const key of ["text", "date", "priority"]) fields[key].value = task[key];
  } else {
    byId("delete-text").textContent = task.text;
  }
  dialog.dataset.id = task.id;
  dialog.dataset.etag = task.etag;
  dialog.querySelector(".error").hidden = true;
  dialog.showModal();
};

for (const dialog of [editor, deletion]) {
  const editing = dialog === editor;
  const form = dialog.querySelector("form");
  dialog.querySelector("[type=button]").onclick = () => dialog.close();
  dialog.oncancel = event => { if (busy) event.preventDefault(); };
  form.onsubmit = async event => {
    event.preventDefault();
    const id = dialog.dataset.id;
    const body = editing ? Object.fromEntries(new FormData(form)) : undefined;
    const options = { body, dialog, etag: dialog.dataset.etag };
    if (await request(editing ? "PUT" : "DELETE", "/tasks/" + id, options)) {
      dialog.close();
      resume(id, editing ? "edit" : "delete");
    }
  };
}

document.addEventListener("visibilitychange", () => {
  if (!document.hidden && !busy && !document.querySelector("dialog[open]")) load();
});
render();
load();

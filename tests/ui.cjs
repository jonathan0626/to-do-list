// Every viewport gets its own Flask process, temporary SQLite file and browser context.
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const path = require("node:path");
const { chromium } = require("playwright");

const fixture = String.raw`
import logging
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from threading import Thread
from werkzeug.serving import make_server
from app import create_app

logging.getLogger("werkzeug").setLevel(logging.ERROR)
with TemporaryDirectory() as directory:
    app = create_app({"TESTING": True, "DATABASE": Path(directory) / "test.sqlite3"})
    with make_server("127.0.0.1", 0, app) as server:
        thread = Thread(target=server.serve_forever)
        thread.start()
        print(server.server_port, flush=True)
        sys.stdin.buffer.read()
        server.shutdown()
        thread.join()
`;

async function checkFit(page) {
  const fits = await page.evaluate(async () => {
    await document.fonts.ready;
    const dialog = document.querySelector("dialog[open]");
    const box = dialog?.getBoundingClientRect();
    return document.documentElement.scrollWidth <= innerWidth &&
      (!dialog || (box.left >= 0 && box.right <= innerWidth && dialog.scrollWidth <= dialog.clientWidth));
  });
  assert.ok(fits, "Horizontal overflow at " + page.viewportSize().width + "px");
}

async function exercise(page, origin) {
  page.setDefaultTimeout(6000);
  const form = page.locator("#task-form");
  const editor = page.locator("#editor");
  const deletion = page.locator("#deletion");
  const sort = page.locator("#sort-tasks");
  const row = id => page.locator('#tasks > li[data-id="' + id + '"]');
  const action = (id, name) => row(id).locator('button[data-action="' + name + '"]');
  const filter = name => page.locator('[data-filter="' + name + '"]').click();
  const submit = container => container.locator('button[type="submit"]');
  const order = (...ids) => page.waitForFunction(expected => {
    const rows = Array.from(document.querySelectorAll("#tasks > li[data-id]"));
    return rows.filter(li => li.getClientRects().length).map(li => li.dataset.id).join(",") === expected;
  }, ids.join(","));

  async function request(method, endpoint, perform, status = 200) {
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url() === origin + endpoint && r.request().method() === method),
      perform(),
    ]);
    assert.equal(response.status(), status, method + " " + endpoint);
    return response.json();
  }

  async function fill(container, text, date, priority) {
    await container.locator("[name=text]").fill(text);
    await container.locator("[name=date]").fill(date);
    await container.locator("select[name=priority]").selectOption(priority);
  }

  // Midnight before the spring DST change in New York, then a 23-hour day.
  await page.clock.install({ time: new Date("2024-03-10T04:59:00Z") });
  const initial = await request("GET", "/tasks", () => page.goto(origin));
  assert.deepEqual(initial.tasks, []);
  const dueDate = form.locator("[name=date]");
  assert.equal(await dueDate.inputValue(), "2024-03-09");
  await page.clock.fastForward(90000);
  assert.equal(await dueDate.inputValue(), "2024-03-10");
  await form.locator("[name=text]").fill("Review schedule");
  await request("POST", "/tasks", () => submit(form).click(), 201);
  await order(1);
  assert.equal(await row(1).locator("time").textContent(), "Today");
  await dueDate.fill("2024-03-12");
  await action(1, "toggle").focus();
  await page.clock.fastForward(23 * 60 * 60 * 1000);
  assert.equal(await page.locator("#today").getAttribute("datetime"), "2024-03-11");
  assert.equal(await dueDate.inputValue(), "2024-03-12");
  assert.equal(await row(1).locator("time").getAttribute("aria-label"), "Overdue, 2024-03-10");
  assert.ok(await action(1, "toggle").evaluate(node => document.activeElement === node));
  await checkFit(page);
  await action(1, "edit").click();
  await fill(editor, "Review schedule", "2028-03-01", "high");
  await request("PUT", "/tasks/1", () => submit(editor).click());
  await order(1);
  await fill(form, "買牛奶 " + "x".repeat(100), "2028-02-29", "low");
  await request("POST", "/tasks", () => submit(form).click(), 201);
  await order(2, 1);
  await checkFit(page);
  await sort.selectOption("priority");
  await order(1, 2);
  await sort.selectOption("date");
  await order(2, 1);

  await action(1, "edit").press("Enter");
  await editor.waitFor();
  await checkFit(page);
  await editor.locator("[name=text]").fill("Discard");
  await page.keyboard.press("Escape");
  await editor.waitFor({ state: "hidden" });
  await action(1, "edit").click();
  await editor.waitFor();
  assert.equal(await editor.locator("[name=text]").inputValue(), "Review schedule");
  await fill(editor, "Read notes", "2028-02-28", "medium");
  await request("PUT", "/tasks/1", () => submit(editor).press("Enter"));
  await editor.waitFor({ state: "hidden" });
  await order(1, 2);
  assert.match(await row(1).textContent(), /Read notes/);

  await request("PUT", "/tasks/1", () => action(1, "toggle").click());
  await filter("completed");
  await order(1);
  await filter("open");
  await order(2);
  await filter("all");
  await order(1, 2);
  const saved = await request("GET", "/tasks", () => page.reload());
  const { etag, ...savedTask } = saved.tasks[0];
  assert.ok(etag);
  assert.deepEqual(savedTask, {
    id: 1, text: "Read notes", date: "2028-02-28", priority: "medium", completed: true,
  });
  await order(1, 2);
  const reopened = await request("PUT", "/tasks/1", () => action(1, "toggle").click());
  assert.equal(reopened.tasks[0].completed, false);
  await filter("open");
  await order(1, 2);

  await action(2, "delete").click();
  await deletion.waitFor();
  await checkFit(page);
  await page.keyboard.press("Escape");
  await deletion.waitFor({ state: "hidden" });
  await order(1, 2);
  await action(2, "delete").click();
  await request("DELETE", "/tasks/2", () => submit(deletion).click());
  await deletion.waitFor({ state: "hidden" });
  await order(1);
  await checkFit(page);

  await fill(form, "Keep this draft", "2028-03-01", "high");
  await page.route(origin + "/tasks", route => route.fulfill({
    status: 503, json: { error: "Task storage is unavailable. Try again." },
  }), { times: 1 });
  await request("POST", "/tasks", () => submit(form).click(), 503);
  await page.waitForLoadState("networkidle");
  assert.equal(await form.locator("[name=text]").inputValue(), "Keep this draft");
  await order(1);
  await checkFit(page);
  assert.match(await page.locator("main .error").textContent(), /unavailable/);
  await request("POST", "/tasks", () => submit(form).click(), 201);
  await order(1, 3);
  assert.equal(await form.locator("[name=text]").inputValue(), "");
  assert.equal(await page.locator("main .error").isVisible(), false);
  assert.match(await row(3).textContent(), /Keep this draft/);

  // A second tab changes the task while a modal holds an older snapshot.
  const editElsewhere = async text => {
    const response = await page.request.put(origin + "/tasks/1", { data: { text } });
    assert.equal(response.status(), 200);
  };
  await action(1, "edit").click();
  await editor.locator("[name=text]").fill("Unsubmitted draft");
  await editElsewhere("Newer task");
  await request("PUT", "/tasks/1", () => submit(editor).click(), 412);
  await editor.locator(".error").waitFor();
  assert.equal(await editor.locator("[name=text]").inputValue(), "Unsubmitted draft");
  await checkFit(page);
  await request("GET", "/tasks", () => page.keyboard.press("Escape"));
  await row(1).getByText("Newer task", { exact: true }).waitFor();

  await action(1, "delete").click();
  await editElsewhere("Keep this task");
  await request("DELETE", "/tasks/1", () => submit(deletion).click(), 412);
  await deletion.locator(".error").waitFor();
  await request("GET", "/tasks", () => deletion.getByRole("button", { name: "Cancel" }).click());
  await row(1).getByText("Keep this task", { exact: true }).waitFor();

  await editElsewhere("Updated reminder");
  await request("PUT", "/tasks/1", () => action(1, "toggle").click(), 412);
  await request("GET", "/tasks", () => page.locator("#refresh").click());
  await row(1).getByText("Updated reminder", { exact: true }).waitFor();

  // SQLite commits successfully but the browser never receives the acknowledgement.
  const task = "Confirm lab booking";
  const retry = page.locator("#pending");
  await fill(form, task, "2028-03-02", "medium");
  let firstKey;
  await page.route(origin + "/tasks", async route => {
    firstKey = route.request().headers()["idempotency-key"];
    const saved = await route.fetch();
    assert.equal(saved.status(), 201);
    await route.abort();
  }, { times: 1 });
  await submit(form).click();
  await retry.waitFor();
  assert.ok(firstKey);
  assert.equal(await form.locator("[name=text]").inputValue(), task);
  await checkFit(page);
  const snapshot = await request("GET", "/tasks", () => page.reload());
  await order(1, 3, 4);
  await retry.waitFor();
  assert.equal(await form.locator("[name=text]").inputValue(), task);
  await form.locator("[name=text]").fill("Another draft");
  assert.match(await submit(form).textContent(), /Add task/);
  await form.locator("[name=text]").fill(task);
  assert.match(await submit(form).textContent(), /Retry save/);
  const [retryRequest, confirmed] = await Promise.all([
    page.waitForRequest(r => r.method() === "POST" && r.url() === origin + "/tasks"),
    request("POST", "/tasks", () => submit(form).click()),
  ]);
  assert.equal(retryRequest.headers()["idempotency-key"], firstKey);
  assert.deepEqual(confirmed, snapshot);
  await retry.waitFor({ state: "hidden" });
  await order(1, 3, 4);

  // A new, intentional save of identical details is still a separate task.
  await fill(form, task, "2028-03-02", "medium");
  await request("POST", "/tasks", () => submit(form).click(), 201);
  await order(1, 3, 4, 5);
  assert.equal(await page.getByText(task, { exact: true }).count(), 2);

  // A request that never reaches the server can safely be dismissed.
  await fill(form, "Pending draft", "2028-03-03", "low");
  await page.route(origin + "/tasks", route => route.abort(), { times: 1 });
  await submit(form).click();
  await retry.waitFor();
  await form.locator("[name=text]").fill("Keep the newer draft");
  await page.locator("#dismiss").click();
  assert.equal(await form.locator("[name=text]").inputValue(), "Keep the newer draft");
  await retry.waitFor({ state: "hidden" });
  await order(1, 3, 4, 5);

  // In private browsing, even reading sessionStorage can throw.
  await page.evaluate(() => Object.defineProperty(window, "sessionStorage", {
    get() { throw new DOMException("Storage blocked", "SecurityError"); },
  }));
  await page.route(origin + "/tasks", async route => {
    const saved = await route.fetch();
    assert.equal(saved.status(), 201);
    await route.abort();
  }, { times: 1 });
  await submit(form).click();
  await retry.waitFor();
  await request("POST", "/tasks", () => submit(form).click(), 200);
  await retry.waitFor({ state: "hidden" });
  await order(1, 3, 4, 5, 6);
}

async function scenario(browser, width, height) {
  const python = process.env.PYTHON || (process.platform === "win32" ? "python" : "python3");
  const server = spawn(python, ["-B", "-c", fixture], {
    cwd: path.resolve(__dirname, ".."), windowsHide: true, stdio: ["pipe", "pipe", "inherit"],
  });
  const exit = once(server, "exit");
  let context;
  try {
    const [data] = await Promise.race([
      once(server.stdout, "data"),
      exit.then(() => { throw Error("Flask fixture stopped during startup"); }),
    ]);
    const port = Number(data);
    assert.ok(port > 0 && port < 65536);
    const origin = "http://127.0.0.1:" + port;
    context = await browser.newContext({
      timezoneId: "America/New_York",
      viewport: { width, height }, hasTouch: width < 768, isMobile: width < 768, serviceWorkers: "block",
    });
    const errors = [];
    await context.route("**/*", route => {
      const url = route.request().url();
      if (new URL(url).origin === origin) return route.continue();
      errors.push("Unexpected network request " + url);
      return route.abort();
    });
    await context.routeWebSocket("**/*", socket => {
      errors.push("Unexpected WebSocket " + socket.url());
      return socket.close();
    });
    const page = await context.newPage();
    page.on("pageerror", error => errors.push(error.message));
    await exercise(page, origin);
    assert.deepEqual(errors, []);
    console.log("Task flow passed at " + width + "x" + height);
  } finally {
    server.stdin.end();
    await context?.close();
    const [status] = await exit;
    assert.equal(status, 0, "The Flask fixture failed");
  }
}

async function main() {
  const browser = await chromium.launch({ headless: true, args: ["--disable-background-networking"] });
  try {
    for (const size of [[320, 680], [390, 844], [1440, 900]]) await scenario(browser, ...size);
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });

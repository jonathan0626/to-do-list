# To-do list

A single-user task list built with Flask, SQLite and vanilla JavaScript. Plan by due date or priority, check off tasks and reopen them without losing your place.

<picture>
  <source media="(max-width: 640px)" srcset="./docs/mobile.webp">
  <img src="./docs/desktop.webp" width="100%" alt="Five sample tasks sorted by due date, with two completed and three still open">
</picture>

[Phone preview](docs/mobile.webp) · [Desktop preview](docs/desktop.webp) · [Run locally](#run-locally) · [Tests](#tests)

## Run locally

Use Python 3.10 or newer.

```sh
git clone https://github.com/jonathan0626/to-do-list.git
cd to-do-list
python -m venv .venv
```

Activate the environment with `source .venv/bin/activate` on macOS or Linux, or `.\.venv\Scripts\Activate.ps1` in PowerShell.

```sh
python -m pip install -r requirements.txt
python app.py
```

Open [127.0.0.1:5000](http://127.0.0.1:5000). The first run creates an empty list in `instance/tasks.sqlite3`. Stop the server before copying this file for a backup. The app has no sign-in or account separation, so keep it on localhost.

## Working with tasks

- **Plan** by typing a task, setting its date and choosing a priority. At local midnight the list refreshes due dates and overdue markers. The empty form follows today unless you’ve already picked a date or started a draft.
- **Retry save** if the connection drops. The tab keeps one unconfirmed draft in session storage for up to 24 hours, even across a reload. If storage is blocked, retry before leaving the page. Dismiss the draft to start over, or change its details to add a separate task.
- **Review** open or completed tasks. The progress bar always counts the full list.
- **Edit** a task in place. If another tab changes the task, your draft stays open so you can copy it. Cancel or press **Esc** to see the latest version before trying again.

## API

[Flask](app.py) validates input and returns JSON. Each write and its updated list share one SQLite transaction. The [client](static/app.js) sends an explicit completion state so repeating an update cannot flip a task back.

| Request | Result |
| --- | --- |
| `GET /tasks` | Full list in `tasks` |
| `GET /tasks/<id>` | One record in `task` |
| `POST /tasks` | Return the current list with HTTP 201 for a new task or 200 for a confirmed retry |
| `PUT /tasks/<id>` | Update the supplied fields and return the list |
| `DELETE /tasks/<id>` | Remove the record and return the list |

Send JSON with `text` (1–200 characters), `date` (`YYYY-MM-DD`) and `priority` (`low`, `medium` or `high`). The optional boolean `completed` defaults to `false`.

Each task includes a read-only `etag`. The web app sends it in `If-Match` on updates and deletions. API clients can reuse the quoted `ETag` header from `GET /tasks/<id>` directly. A stale tag returns HTTP 412 without changing the task. Omitting the header keeps unconditional writes available.

For safe retries, send a unique `Idempotency-Key` header with each new task and reuse it only when retrying that request. Keys accept 1–128 ASCII letters, digits or `._:-`. SQLite saves the key and a fingerprint of the validated fields in the same transaction as the task.

Within 24 hours, a matching retry returns the latest list without undoing edits. Reusing the key for different fields returns HTTP 409. Retrying a deleted task returns HTTP 410. A request with an expired key or no key creates a new task.

## Tests

Run the API tests in the active Python environment.

```sh
python -m unittest discover -s tests -v
```

The browser tests also require Node.js 20 or newer. They start a temporary server and database for each viewport at 320, 390 and 1440 pixels.

```sh
npm ci
npx playwright install --only-shell chromium
npm run test:ui
```

[MIT License](LICENSE)

"""Local task list with persistent, per-request SQLite transactions."""

from contextlib import closing, contextmanager
from datetime import date
from pathlib import Path
import sqlite3

from flask import Flask, abort, current_app, jsonify, render_template, request
from werkzeug.exceptions import HTTPException
from werkzeug.http import generate_etag

SCHEMA = """
CREATE TABLE IF NOT EXISTS tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    text TEXT NOT NULL CHECK (length(text) BETWEEN 1 AND 200),
    date TEXT NOT NULL,
    priority TEXT NOT NULL CHECK (priority IN ('low', 'medium', 'high')),
    completed INTEGER NOT NULL DEFAULT 0 CHECK (completed IN (0, 1))
)
"""
FIELDS = ("text", "date", "priority", "completed")


@contextmanager
def transaction(path):
    # Each request owns its connection. A write and its returned list share one transaction.
    with closing(sqlite3.connect(path, timeout=5)) as db:
        db.row_factory = sqlite3.Row
        with db:
            yield db


def read_fields(*, creating=False):
    data = request.get_json(silent=True)
    if not isinstance(data, dict) or not data:
        abort(400, "Send a nonempty JSON object.")
    if data.keys() - set(FIELDS):
        abort(400, "Unknown task field.")

    if creating or "text" in data:
        text = data.get("text")
        if not isinstance(text, str) or not 1 <= len(text.strip()) <= 200:
            abort(400, "Enter a task with 1 to 200 characters.")
        if "\x00" in text or any(0xD800 <= ord(c) <= 0xDFFF for c in text):
            abort(400, "Enter valid Unicode text.")
        data["text"] = text.strip()

    if creating or "date" in data:
        value = data.get("date")
        try:
            canonical = date.fromisoformat(value).isoformat()
        except (TypeError, ValueError):
            canonical = None
        if not canonical or canonical != value:
            abort(400, "Enter a valid date in YYYY-MM-DD format.")

    if (creating or "priority" in data) and data.get("priority") not in ("low", "medium", "high"):
        abort(400, "Choose low, medium or high priority.")
    if "completed" in data and not isinstance(data["completed"], bool):
        abort(400, "Completed must be true or false.")
    if creating:
        data.setdefault("completed", False)
    return {key: data.get(key) for key in FIELDS}


def serialize(row):
    task = {**row, "completed": bool(row["completed"])}
    # Derive a stable tag from the task alone, independent of other tasks and restarts.
    task["etag"] = generate_etag(current_app.json.dumps(task, sort_keys=True).encode())
    return task


def task_list(db):
    rows = db.execute("SELECT id, text, date, priority, completed FROM tasks ORDER BY id")
    return jsonify(tasks=[serialize(row) for row in rows])


def create_app(config=None):
    app = Flask(__name__)
    app.config.from_mapping(DATABASE=Path(app.instance_path) / "tasks.sqlite3")
    if config:
        app.config.update(config)
    path = Path(app.config["DATABASE"])
    path.parent.mkdir(parents=True, exist_ok=True)
    with transaction(path) as db:
        db.execute(SCHEMA)

    @app.errorhandler(HTTPException)
    def api_error(error):
        if request.path != "/tasks" and not request.path.startswith("/tasks/"):
            return error
        message = "Task not found." if error.code == 404 else error.description
        response = error.get_response()
        response.set_data(app.json.dumps({"error": message}))
        response.mimetype = "application/json"
        return response

    @app.errorhandler(sqlite3.OperationalError)
    def storage_error(error):
        app.logger.error("Task storage unavailable: %s", error)
        return jsonify(error="Task storage is unavailable. Try again."), 503

    @app.after_request
    def prevent_stale_lists(response):
        if response.is_json:
            response.cache_control.no_store = True
        return response

    @app.get("/")
    def index():
        return render_template("index.html")

    @app.route("/tasks", methods=["GET", "POST"])
    def collection():
        with transaction(path) as db:
            if request.method == "POST":
                db.execute(
                    "INSERT INTO tasks (text, date, priority, completed) "
                    "VALUES (:text, :date, :priority, :completed)",
                    read_fields(creating=True),
                )
                return task_list(db), 201
            return task_list(db)

    @app.route("/tasks/<int:task_id>", methods=["GET", "PUT", "DELETE"])
    def detail(task_id):
        if not 1 <= task_id <= 2**63 - 1:
            abort(404)
        with transaction(path) as db:
            reading = request.method in ("GET", "HEAD")
            conditional = "If-Match" in request.headers
            if not reading and conditional:
                # Reserve the writer before checking so another tab cannot slip in a write.
                db.execute("BEGIN IMMEDIATE")
            if reading or conditional:
                row = db.execute(
                    "SELECT id, text, date, priority, completed FROM tasks WHERE id = ?", (task_id,)
                ).fetchone()
                if row is None:
                    abort(404)
                task = serialize(row)
                if reading:
                    response = jsonify(task=task)
                    response.set_etag(task["etag"])
                    return response
                if not request.if_match.contains(task["etag"]):
                    abort(412, "This task changed elsewhere. Reload before trying again.")

            if request.method == "PUT":
                # Only absent fields are NULL. An explicit false sets completed to zero.
                changed = db.execute(
                    """UPDATE tasks SET
                           text = COALESCE(:text, text),
                           date = COALESCE(:date, date),
                           priority = COALESCE(:priority, priority),
                           completed = COALESCE(:completed, completed)
                       WHERE id = :id""",
                    {**read_fields(), "id": task_id},
                )
            else:
                changed = db.execute("DELETE FROM tasks WHERE id = ?", (task_id,))
            if not changed.rowcount:
                abort(404)
            return task_list(db)

    return app


if __name__ == "__main__":
    create_app().run(host="127.0.0.1", port=5000, debug=False)

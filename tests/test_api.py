"""Exercise the Flask API using temporary SQLite databases only."""

from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from app import create_app

TASK = {"text": "Review schedule", "date": "2028-02-29", "priority": "medium"}


class TaskTests(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.config = {"TESTING": True, "DATABASE": Path(directory.name) / "tasks.sqlite3"}
        self.app = create_app(self.config)
        self.client = self.app.test_client()

    def seed(self, **changes):
        response = self.client.post("/tasks", json={**TASK, **changes})
        self.assertEqual(response.status_code, 201)
        return response.get_json()["tasks"][-1]

    def check_error(self, response, status=400):
        self.assertEqual(response.status_code, status)
        self.assertTrue(response.is_json)
        self.assertTrue(response.get_json()["error"])

    def test_restart_preserves_edits_and_deletions(self):
        self.assertEqual(self.client.get("/tasks").get_json(), {"tasks": []})
        first = self.seed(text="  買牛奶  ")
        second = self.seed(priority="high")
        self.assertEqual(first["text"], "買牛奶")
        self.assertIs(first["completed"], False)
        self.assertEqual(self.client.get("/tasks/1").get_json(), {"task": first})
        changed = self.client.put("/tasks/2", json={"date": "2028-03-01", "completed": True})
        second.update(date="2028-03-01", completed=True)
        self.assertEqual(changed.get_json(), {"tasks": [first, second]})
        self.assertEqual(self.client.delete("/tasks/1").get_json(), {"tasks": [second]})

        restarted = create_app(self.config).test_client()
        response = restarted.get("/tasks")
        self.assertEqual(response.get_json(), {"tasks": [second]})
        self.assertTrue(response.cache_control.no_store)
        restarted.delete("/tasks/2")
        self.assertGreater(self.seed()["id"], 2)

    def test_put_retries_set_completion_without_toggling(self):
        self.seed()
        for flag in (True, True, False, False):
            response = self.client.put("/tasks/1", json={"completed": flag})
            self.assertEqual(response.status_code, 200)
            task = response.get_json()["tasks"][0]
            self.assertIs(task["completed"], flag)
            self.assertEqual(task, dict(TASK, id=1, completed=flag))
        self.client.put("/tasks/1", json={"completed": True})
        renamed = self.client.put("/tasks/1", json={"text": "  Check plans "})
        self.assertEqual(renamed.get_json()["tasks"][0],
                         dict(TASK, id=1, text="Check plans", completed=True))

    def test_invalid_changes_leave_the_saved_task_intact(self):
        task = self.seed(text="x" * 200)
        for change in [
            {"text": "   "}, {"text": 3}, {"text": "x" * 201}, {"text": "bad\x00text"},
            {"text": "\ud800"}, {"date": "2027-02-29"}, {"date": "2028-2-3"},
            {"date": "20280229"}, {"date": "2028-W09-2"}, {"date": None},
            {"priority": ["low"]}, {"priority": "urgent"}, {"completed": "true"},
            {"completed": 1}, {"completed": None}, {"text": "Valid", "priority": "bad"},
            {"id": 7}, {"extra": 0},
        ]:
            with self.subTest(change=change):
                self.check_error(self.client.post("/tasks", json={**TASK, **change}))
                self.check_error(self.client.put("/tasks/1", json=change))
        self.assertEqual(self.client.get("/tasks").get_json(), {"tasks": [task]})

    def test_missing_fields_and_non_object_input(self):
        for key in TASK:
            body = TASK.copy()
            del body[key]
            self.check_error(self.client.post("/tasks", json=body))
        self.seed()
        for action, path in [(self.client.put, "/tasks/1"), (self.client.post, "/tasks")]:
            for body in ("{", "null", "[]", "{}", "false"):
                self.check_error(action(path, data=body, content_type="application/json"))
            self.check_error(action(path, data="text/plain"))

    def test_missing_task_returns_json(self):
        for key in ("1", "0", "-1", "abc", str(2**63)):
            path = "/tasks/" + key
            self.check_error(self.client.get(path), 404)
            self.check_error(self.client.put(path, json={"completed": True}), 404)
            self.check_error(self.client.delete(path), 404)

    def test_concurrent_clients_keep_distinct_records(self):
        def add(index):
            return self.app.test_client().post("/tasks", json={**TASK, "text": str(index)})

        with ThreadPoolExecutor(max_workers=4) as pool:
            responses = list(pool.map(add, range(12)))
        self.assertTrue(all(r.status_code == 201 for r in responses))
        tasks = self.client.get("/tasks").get_json()["tasks"]
        self.assertEqual([task["id"] for task in tasks], list(range(1, 13)))
        self.assertEqual({task["text"] for task in tasks}, {str(i) for i in range(12)})

"""TODO + Pomodoro API service (baseline).

The E2E collaboration scenario replaces this file with the delivered
implementation. The baseline keeps the repository runnable on its own.
"""
from http.server import BaseHTTPRequestHandler, HTTPServer
import json

from storage import load_tasks, save_tasks


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):  # noqa: N802
        if self.path == "/tasks":
            self._json({"tasks": load_tasks()})
        elif self.path == "/health":
            self._json({"ok": True})
        else:
            self.send_error(404)

    def do_POST(self):  # noqa: N802
        if self.path == "/tasks":
            length = int(self.headers.get("content-length", "0"))
            payload = json.loads(self.rfile.read(length) or b"{}")
            tasks = load_tasks()
            tasks.append({"id": len(tasks) + 1, "title": payload.get("title", ""), "done": False})
            save_tasks(tasks)
            self._json({"task": tasks[-1]})
        else:
            self.send_error(404)

    def _json(self, payload):
        body = json.dumps(payload).encode()
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


if __name__ == "__main__":
    HTTPServer(("127.0.0.1", 8101), Handler).serve_forever()

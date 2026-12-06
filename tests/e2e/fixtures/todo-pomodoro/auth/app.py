"""User management + session service (baseline).

The E2E collaboration scenario replaces this file with the delivered
implementation. The baseline keeps the repository runnable on its own.
"""
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
from pathlib import Path

USERS = Path(__file__).with_name("users.json")


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):  # noqa: N802
        if self.path == "/health":
            self._json({"ok": True})
        else:
            self.send_error(404)

    def do_POST(self):  # noqa: N802
        if self.path == "/register":
            length = int(self.headers.get("content-length", "0"))
            payload = json.loads(self.rfile.read(length) or b"{}")
            users = json.loads(USERS.read_text("utf-8"))
            user = {"id": len(users) + 1, "email": payload.get("email", ""), "role": "member"}
            users.append(user)
            USERS.write_text(json.dumps(users, ensure_ascii=False, indent=2), "utf-8")
            self._json({"user": user})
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
    HTTPServer(("127.0.0.1", 8100), Handler).serve_forever()

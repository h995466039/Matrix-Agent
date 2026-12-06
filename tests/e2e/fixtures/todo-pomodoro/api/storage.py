"""JSON-file persistence for tasks, pomodoro sessions and archives."""
from pathlib import Path
import json

DATA = Path(__file__).with_name("tasks.json")


def _read(path: Path, fallback):
    if not path.exists():
        return fallback
    return json.loads(path.read_text("utf-8"))


def load_tasks():
    return _read(DATA, [])


def save_tasks(tasks):
    DATA.write_text(json.dumps(tasks, ensure_ascii=False, indent=2), "utf-8")

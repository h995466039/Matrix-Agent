import json
import unittest
from pathlib import Path


class UsersFixtureTest(unittest.TestCase):
    def test_demo_owner_exists(self):
        users = json.loads(Path(__file__).with_name("users.json").read_text("utf-8"))
        self.assertTrue(any(user["role"] == "owner" for user in users))


if __name__ == "__main__":
    unittest.main()

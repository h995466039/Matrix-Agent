import unittest

from storage import load_tasks, save_tasks


class StorageTest(unittest.TestCase):
    def test_round_trip(self):
        save_tasks([{"id": 1, "title": "Write the plan"}])
        self.assertEqual(load_tasks()[0]["title"], "Write the plan")


if __name__ == "__main__":
    unittest.main()

"""The token monitor's process handling: restart after a crash, and a clear reason when it cannot run."""
import json
import unittest
from unittest import mock

from qc_hub import vswarehouse_service as svc


class _Proc:
    def __init__(self, exit_code=None):
        self.exit_code = exit_code

    def poll(self):
        return self.exit_code


class VSWarehouseServiceTest(unittest.TestCase):
    def setUp(self):
        for name, value in {"_proc": None, "_wanted": True, "_installing": False,
                            "_last_launch": float("-inf"), "_problem": "down"}.items():
            p = mock.patch.object(svc, name, value)
            p.start()
            self.addCleanup(p.stop)

    def test_missing_node_is_named_in_the_error(self):
        with mock.patch.object(svc, "_find_node", return_value=None):
            status, _, _, body = svc.request("GET", "/api/modules")
        self.assertEqual(status, 503)
        self.assertIn("Node.js", json.loads(body)["error"])

    def test_dead_service_is_restarted_but_not_on_every_request(self):
        svc._proc = _Proc(exit_code=1)
        with mock.patch.object(svc, "_find_node", return_value="node"), \
                mock.patch.object(svc.Path, "is_dir", return_value=True), \
                mock.patch.object(svc, "_launch") as launch:
            svc._ensure_running()
            svc._ensure_running()
        launch.assert_called_once_with("node")

    def test_not_started_after_stop(self):
        svc._wanted = False
        with mock.patch.object(svc, "_launch") as launch:
            self.assertEqual(svc.request("GET", "/api/modules")[0], 503)
        launch.assert_not_called()


if __name__ == "__main__":
    unittest.main()

"""Offline executable checks of the actual host helpers; no Docker, DNS request, IMDS connection or AWS SDK call."""
import errno
import io
import json
import tempfile
import runpy
from pathlib import Path
from unittest.mock import MagicMock, patch

host = Path(__file__).parent / "host"
ship = runpy.run_path(str(host / "ship.py"))
event = {"message": "MX_DEPENDENCY", "working": False, "dependency": "Store", "id": "ignored", "error": "ignored"}
assert ship["project"](event) == {"code": "MX_DEPENDENCY", "message": "MX_DEPENDENCY", "working": False, "dependency": "Store"}
assert ship["project"]({"message": "not an exported event"}) is None
assert ship["project"]({"message": "MX_MESSAGE", "outcome": "not_recorded"})["outcome"] == "not_recorded"
fact = ship["project"]({"code": "MX_MESSAGE", "body_bytes": 11, "verdicts": {"spam": "GRAY", "dkim": "free text"}})
assert fact["verdicts"] == {"spam": "GRAY"} and fact["body_bytes"] == 11

for results, blocked in [([errno.ETIMEDOUT, errno.ENETUNREACH], True), ([0], False),
                          ([errno.ETIMEDOUT, 0], False), ([errno.EACCES], False)]:
    conn = MagicMock()
    conn.__enter__.return_value.connect_ex.side_effect = results
    with patch("socket.socket", return_value=conn):
        try:
            runpy.run_path(str(host / "probe.py"))
        except SystemExit:
            assert not blocked
        else:
            assert blocked
# A rotated journal resumes from the last acknowledged timestamp, rather than getting stuck on a missing cursor.
with tempfile.TemporaryDirectory() as d:
    state = Path(d) / "cursor"
    state.write_text(json.dumps({"cursor": "expired", "micros": 2000000}))
    command = ship["batch"].__globals__
    with patch.dict(command, {"STATE": state}), patch("subprocess.Popen") as spawn:
        proc = spawn.return_value.__enter__.return_value
        proc.stdout = io.BytesIO(b"")
        proc.wait.return_value = 1
        try:
            ship["batch"]("unused")
        except RuntimeError:
            pass
        else:
            raise AssertionError("a failed journal read must retry")
    assert json.loads(state.read_text()) == {"micros": 2000000}
print("Host event projection and dual-stack startup gate passed")

"""Forward bounded gateway facts. CloudWatch delivery is independent of SMTP and never exports raw diagnostic text."""
import itertools
import json
import os
from pathlib import Path
import shutil
import subprocess
import time
import urllib.request

STATE = Path("/var/lib/nightmail-mx/journal-cursor")
CODES = {"MX_SESSION", "MX_MESSAGE", "MX_HOST", "MX_DEPENDENCY", "MX_SPAM_NOT_SCANNED",
         "MX_SCAN_FAILED", "MX_STORE_FAILED", "MX_COMMIT_TOO_LARGE", "MX_DRAIN_CUT_OFF"}
OUTCOMES = {"accepted", "not_recorded", "commit failed", "commit too large", "checks unavailable",
            "spool failed", "not stored", "refused", "virus", "no free slot"}
NUMBERS = {"size", "body_bytes", "commands", "mail_n", "rcpt_n", "data_n", "accepted_n", "rcpt_kept",
           "store_tries", "commit_tries", "reply_class", "reply_code", "v", "open", "cert_days"} | {
    part + "_ms" for part in ("connect", "greeting", "tls_wait", "tls", "mail", "rcpt", "data", "eod", "slot",
                              "checks", "spf", "dkim", "dmarc", "rspamd", "clamd", "ask", "store", "commit",
                              "reply", "connect_to_250", "dot_to_250", "session")}

def project(event):
    code = event.get("code", event.get("message"))
    if not isinstance(code, str) or code not in CODES:
        return None
    result = {"code": code, "message": code}
    for key in NUMBERS:
        value = event.get(key)
        if type(value) is int and 0 <= value < 2**53:
            result[key] = value
    for key, choices in (("outcome", OUTCOMES), ("dependency", {"Lookup", "Commit", "Store", "Scanner"}),
                         ("write_state", {"written", "failed", "none"})):
        value = event.get(key)
        if isinstance(value, str) and value in choices:
            result[key] = value
    for key in ("working", "ready"):
        if type(event.get(key)) is bool:
            result[key] = event[key]
    # Today's terminal outcomes after Checks.run; don't count DATA attempts refused before the slot.
    if code == "MX_MESSAGE" and (result.get("outcome") in {
            "accepted", "not_recorded", "commit failed", "commit too large", "checks unavailable", "not stored", "refused", "virus"
    } or isinstance(event.get("verdicts"), dict) and event["verdicts"].get("spam") is not None):
        result["scanAttempted"] = True
    verdicts = event.get("verdicts")
    if isinstance(verdicts, dict):
        result["verdicts"] = {k: v for k, v in verdicts.items() if k in ("spf", "dkim", "dmarc", "spam", "virus")
                              and isinstance(v, str) and v in ("PASS", "FAIL", "GRAY", "PROCESSING_FAILED")}
    return result

def publish(url, records):
    req = urllib.request.Request(url, data=json.dumps({"logEvents": records}).encode(),
                                 headers={"Content-Type": "application/json"}, method="POST")
    with urllib.request.urlopen(req, timeout=10) as response:
        status = json.load(response)
        if "rejectedLogEventsInfo" in status:
            raise RuntimeError("log batch rejected")

def envelope(timestamp, fact):
    return {"timestamp": timestamp, "message": json.dumps(fact, separators=(",", ":"))}

def sample():
    mem = {k.rstrip(":"): int(n) for k, n, *_ in (line.split() for line in Path("/proc/meminfo").read_text().splitlines())}
    disk = shutil.disk_usage("/")
    return {"message": "MX_HOST_OS", "code": "MX_HOST_OS",
            "memoryPct": round(100*(1-mem["MemAvailable"]/mem["MemTotal"]), 2),
            "diskPct": round(100*disk.used/disk.total, 2)}

def checkpoint(value):
    temp = STATE.with_suffix(".new")
    temp.write_text(json.dumps(value))
    os.replace(temp, STATE)

def batch(url):
    now = int(time.time()*1000)
    # Output is ordered oldest first. Stop at the batch boundary; resume only after AWS acknowledges delivery.
    previous = json.loads(STATE.read_text()) if STATE.exists() else {}
    if "cursor" in previous:
        start = ["--after-cursor", previous["cursor"]]
    else:
        start = ["--since", "@"+str(previous["micros"]//1000000)] if previous else ["--since", "14 days ago"]
    cmd = ["journalctl", "--no-pager", "-o", "json", *start, "CONTAINER_NAME=mx-gateway"]
    records, cursor, count = [], None, 0
    with subprocess.Popen(cmd, stdout=subprocess.PIPE) as proc:
        try:
            for line in itertools.islice(proc.stdout, 256):
                row = json.loads(line)
                ts = int(row["__REALTIME_TIMESTAMP"])//1000
                if records and ts - records[0]["timestamp"] >= 86400000:
                    break
                cursor, count = {"cursor": row["__CURSOR"], "micros": int(row["__REALTIME_TIMESTAMP"])}, count+1
                try:
                    event = json.loads(row["MESSAGE"])
                except (KeyError, TypeError, ValueError, UnicodeError):
                    continue
                fact = project(event) if isinstance(event, dict) else None
                if fact and now-13*86400000 <= ts <= now+3600000:
                    records.append(envelope(ts, fact))
            else:
                if count < 256 and proc.wait() != 0:
                    if "cursor" in previous:
                        # Vacuum can remove a saved cursor. Replay from that second; bounded duplicates beat a gap.
                        checkpoint({"micros": previous["micros"]})
                    raise RuntimeError("journal read failed")
        finally:
            proc.terminate()
    if records:
        publish(url, sorted(records, key=lambda r: r["timestamp"]))
    if cursor:
        checkpoint(cursor)
    return count

def run():
    url = Path("/etc/nightmail-mx/log-url").read_text().strip()
    next_sample = 0
    while True:
        if time.monotonic() >= next_sample:
            publish(url, [envelope(int(time.time()*1000), sample())])
            next_sample = time.monotonic()+30
        if batch(url) < 256:
            time.sleep(2)

if __name__ == "__main__":
    run()

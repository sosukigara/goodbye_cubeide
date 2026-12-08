"""DAP round-trip against scripts/stm32_dap.py with --mock (no hardware).

Drives the adapter over stdio with Content-Length framing and asserts the
spike contract: initialize -> attach -> threads -> pause -> stackTrace ->
scopes -> hierarchical variables -> setVariable (readback) ->
continue -> disconnect.
"""
import json
import os
import select
import subprocess
import sys

import pytest

SCRIPTS = os.path.join(os.path.dirname(os.path.abspath(__file__)),
                       "..", "scripts")
DAP = os.path.join(SCRIPTS, "stm32_dap.py")

RESOLUTION = {
    "elf": "/tmp/fake.elf",
    "base": "0x20000000",
    "size": 16,
    "end": "0x20000010",
    "has_debug_info": True,
    "backend": "pyelftools",
    "symbols": [
        {"name": "drive.kp", "address": "0x20000000", "offset": 0,
         "size": 4, "type": "float", "kind": "float", "signed": True},
        {"name": "sys.count", "address": "0x20000004", "offset": 4,
         "size": 4, "type": "uint32_t", "kind": "scalar", "signed": False},
        {"name": "sys.armed", "address": "0x20000008", "offset": 8,
         "size": 1, "type": "bool", "kind": "bool", "signed": False},
    ],
    "tree": {"name": "root", "path": "", "children": [
        {"name": "drive", "path": "drive", "children": [
            {"name": "kp", "path": "drive.kp", "children": []}]},
        {"name": "sys", "path": "sys", "children": [
            {"name": "count", "path": "sys.count", "children": []},
            {"name": "armed", "path": "sys.armed", "children": []}]}]},
}


class DapClient:
    """Minimal blocking DAP client with a hard timeout per message."""

    def __init__(self, proc):
        self.proc = proc
        self.seq = 0

    def send(self, command, arguments=None):
        self.seq += 1
        payload = {"type": "request", "seq": self.seq, "command": command}
        if arguments is not None:
            payload["arguments"] = arguments
        body = json.dumps(payload).encode()
        self.proc.stdin.write(b"Content-Length: %d\r\n\r\n" % len(body))
        self.proc.stdin.write(body)
        self.proc.stdin.flush()
        return self.seq

    def _read_exactly(self, n, timeout=15):
        out = b""
        while len(out) < n:
            ready, _, _ = select.select([self.proc.stdout], [], [], timeout)
            assert ready, "timed out waiting for adapter output"
            chunk = os.read(self.proc.stdout.fileno(), n - len(out))
            assert chunk, "adapter closed stdout"
            out += chunk
        return out

    def _read_message(self, timeout=15):
        raw = b""
        while b"\r\n\r\n" not in raw:
            ready, _, _ = select.select([self.proc.stdout], [], [], timeout)
            assert ready, "timed out waiting for adapter header"
            chunk = os.read(self.proc.stdout.fileno(), 1)
            assert chunk, "adapter closed stdout"
            raw += chunk
        head, _, rest = raw.partition(b"\r\n\r\n")
        length = 0
        for line in head.split(b"\r\n"):
            if line.lower().startswith(b"content-length:"):
                length = int(line.split(b":", 1)[1].strip())
        body = rest
        if len(body) < length:
            body += self._read_exactly(length - len(body), timeout)
        return json.loads(body.decode())

    def request(self, command, arguments=None, timeout=15):
        seq = self.send(command, arguments)
        deadline = timeout
        while True:
            msg = self._read_message(deadline)
            if (msg.get("type") == "response"
                    and msg.get("request_seq") == seq
                    and msg.get("command") == command):
                return msg
            # events interleave; keep waiting for our response


@pytest.fixture()
def adapter(tmp_path):
    res = tmp_path / "resolution.json"
    res.write_text(json.dumps(RESOLUTION), encoding="utf-8")
    proc = subprocess.Popen(
        [sys.executable, DAP, "--mock", "--resolution", str(res)],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE,
        stderr=subprocess.PIPE, cwd=SCRIPTS)
    client = DapClient(proc)
    yield client
    try:
        client.request("disconnect", {}, timeout=10)
    except Exception:  # noqa: BLE001 - teardown is best-effort
        pass
    try:
        proc.wait(timeout=10)
    except subprocess.TimeoutExpired:
        proc.kill()


def test_initialize_attach_threads(adapter):
    init = adapter.request("initialize", {"adapterID": "stm32-dap"})
    assert init["success"] is True
    assert init["body"]["supportsSetVariable"] is True
    attach = adapter.request("attach", {"elf": "/tmp/fake.elf"})
    assert attach["success"] is True, attach.get("message")
    threads = adapter.request("threads")
    assert threads["success"] is True
    assert threads["body"]["threads"] == [{"id": 1, "name": "Cortex-M"}]


def test_pause_stack_scopes_hierarchy_and_write(adapter):
    adapter.request("initialize", {"adapterID": "stm32-dap"})
    adapter.request("attach", {"elf": "/tmp/fake.elf"})
    assert adapter.request("pause")["success"] is True
    frames = adapter.request("stackTrace", {"threadId": 1})
    assert frames["success"] is True
    assert frames["body"]["totalFrames"] == 1
    assert frames["body"]["stackFrames"][0]["name"] == "0x08000100"
    scopes = adapter.request("scopes", {"frameId": 1001})
    assert scopes["success"] is True
    (g,) = scopes["body"]["scopes"]
    assert g["name"] == "Globals"
    top = adapter.request("variables",
                          {"variablesReference": g["variablesReference"]})
    assert top["success"] is True
    by_name = {v["name"]: v for v in top["body"]["variables"]}
    assert set(by_name) == {"drive", "sys"}
    assert by_name["drive"]["variablesReference"] != 0
    assert by_name["drive"]["value"] == "1件"
    leaves = adapter.request(
        "variables",
        {"variablesReference": by_name["sys"]["variablesReference"]})
    kids = {v["name"]: v for v in leaves["body"]["variables"]}
    assert set(kids) == {"count", "armed"}
    assert kids["armed"]["value"] in ("true", "false")
    written = adapter.request("setVariable", {
        "variablesReference": by_name["sys"]["variablesReference"],
        "name": "count",
        "value": "42",
    })
    assert written["success"] is True, written.get("message")
    assert written["body"]["value"] == "42"
    again = adapter.request(
        "variables",
        {"variablesReference": by_name["sys"]["variablesReference"]})
    assert {v["name"]: v for v in again["body"]["variables"]}["count"]["value"] == "42"
    assert adapter.request("continue", {"threadId": 1})["success"] is True


def test_set_variable_rejects_garbage(adapter):
    adapter.request("initialize", {"adapterID": "stm32-dap"})
    adapter.request("attach", {"elf": "/tmp/fake.elf"})
    scopes = adapter.request("scopes", {"frameId": 1001})
    (g,) = scopes["body"]["scopes"]
    leaves = adapter.request(
        "variables",
        {"variablesReference": g["variablesReference"]})
    sys_ref = {v["name"]: v for v in leaves["body"]["variables"]}["sys"][
        "variablesReference"]
    bad = adapter.request("setVariable", {
        "variablesReference": sys_ref, "name": "count", "value": "nope"})
    assert bad["success"] is False
    group = adapter.request("setVariable", {
        "variablesReference": g["variablesReference"],
        "name": "sys", "value": "1"})
    assert group["success"] is False


# ---------------------------------------------------------------------------
# decoder / encoder units
#
# The adapter reads the resolution JSON that elf_resolve.py writes, which is
# snake_case (`bit_size`), while the extension's webviews use camelCase
# (`bitSize`). It also has to understand negative enumerators, because
# -fshort-enums makes `MODE_STOP = -1` a single byte 0xff.
# ---------------------------------------------------------------------------

sys.path.insert(0, SCRIPTS)
import stm32_dap  # noqa: E402

MODE_META = {
    "name": "drive.mode", "address": "0x20000010", "size": 1,
    "kind": "enum", "signed": True, "type": "DriveMode",
    "enumerators": [{"name": "MODE_IDLE", "value": 0},
                    {"name": "MODE_FOLLOW", "value": 2},
                    {"name": "MODE_STOP", "value": -1}],
}


def test_decode_names_a_negative_enumerator():
    assert stm32_dap.decode_value(0xFF, MODE_META) == "MODE_STOP"
    assert stm32_dap.decode_value(0xFE, MODE_META) == "-2 (unknown)"
    assert stm32_dap.decode_value(0x02, MODE_META) == "MODE_FOLLOW"


def test_set_value_encodes_a_negative_enumerator():
    # "set by name" must produce two's complement; -1 used to be refused for
    # not fitting in the one-byte member.
    assert stm32_dap.parse_set_value("MODE_STOP", MODE_META, 1) == (255, "")


def test_bitfields_read_both_key_spellings_and_sign_extend():
    snake = {"name": "ctrl.wide", "address": "0x20000000", "size": 2,
             "kind": "bitfield", "signed": True, "type": "int32_t",
             "bit_size": 9, "bit_offset": 0}
    camel = {"name": "ctrl.wide", "address": "0x20000000", "size": 2,
             "kind": "bitfield", "signed": True, "type": "int32_t",
             "bitSize": 9, "bitOffset": 0}
    for meta in (snake, camel):
        assert stm32_dap.decode_value(0x01FF, meta) == "-1", meta
        assert stm32_dap.decode_value(0x00FF, meta) == "255", meta
    assert stm32_dap.decode_value(0x01FF, dict(snake, signed=False)) == "511"
    # A field that is not tagged bitfield but carries the width still works.
    untagged = dict(camel, kind="scalar", signed=False)
    assert stm32_dap.decode_value(0x01FF, untagged) == "511"


def test_float_set_refuses_out_of_range_instead_of_raising():
    meta = {"kind": "float", "size": 4, "signed": True, "type": "float"}
    value, problem = stm32_dap.parse_set_value("1e40", meta, 4)
    assert value is None and "float" in problem
    assert stm32_dap.parse_set_value("nan", meta, 4)[0] is None
    assert stm32_dap.parse_set_value("1.0", meta, 4) == (0x3F800000, "")


def test_signed_int_upper_bound_rejected():
    meta = {"kind": "scalar", "size": 1, "signed": True, "type": "int8_t"}
    assert stm32_dap.parse_set_value("127", meta, 1) == (127, "")
    assert stm32_dap.parse_set_value("-128", meta, 1) == (128, "")
    assert stm32_dap.parse_set_value("128", meta, 1)[0] is None
    assert stm32_dap.parse_set_value("200", meta, 1)[0] is None
    assert stm32_dap.parse_set_value("-129", meta, 1)[0] is None


def test_double_precision_nan_inf_and_bitfield_bounds():
    import struct
    dbl_meta = {"kind": "float", "size": 8, "signed": True, "type": "double"}
    raw_pi = int.from_bytes(struct.pack("<d", 3.14159265358979), "little")
    assert stm32_dap.decode_value(raw_pi, dbl_meta) == "3.14159265358979"
    flt_meta = {"kind": "float", "size": 4, "signed": True, "type": "float"}
    assert stm32_dap.decode_value(0x7FC00000, flt_meta).startswith("NaN (0x7fc00000)")
    assert stm32_dap.decode_value(0x7F800000, flt_meta).startswith("Inf (0x7f800000)")
    assert stm32_dap.decode_value(0xFF800000, flt_meta).startswith("-Inf (0xff800000)")
    bad_bf = {"kind": "bitfield", "size": 1, "signed": False,
              "bit_size": 6, "bit_offset": 4}
    assert "範囲外" in stm32_dap.decode_value(0xFF, bad_bf)


def test_evaluate_struct_array_and_pagination(tmp_path):
    rich_res = {
        "symbols": [
            {"name": "drive.kp", "address": "0x20000000", "size": 4,
             "type": "float", "kind": "float", "signed": True},
            {"name": "wheels[0]", "address": "0x20000010", "size": 4,
             "type": "int32_t", "kind": "scalar", "signed": True},
            {"name": "wheels[1]", "address": "0x20000014", "size": 4,
             "type": "int32_t", "kind": "scalar", "signed": True},
            {"name": "wheels[2]", "address": "0x20000018", "size": 4,
             "type": "int32_t", "kind": "scalar", "signed": True},
        ],
        "tree": {"name": "root", "path": "", "children": [
            {"name": "drive", "path": "drive", "type": "DriveState",
             "kind": "struct", "address": "0x20000000", "children": [
                 {"name": "kp", "path": "drive.kp", "children": []}]},
            {"name": "wheels", "path": "wheels", "type": "int32_t[3]",
             "kind": "array", "address": "0x20000010", "children": [
                 {"name": "[0]", "path": "wheels[0]", "children": []},
                 {"name": "[1]", "path": "wheels[1]", "children": []},
                 {"name": "[2]", "path": "wheels[2]", "children": []}]},
            {"name": "empty_s", "path": "empty_s", "type": "EmptyStruct",
             "kind": "struct", "children": []},
        ]},
    }
    res_path = tmp_path / "rich.json"
    res_path.write_text(json.dumps(rich_res), encoding="utf-8")
    proc = subprocess.Popen(
        [sys.executable, DAP, "--mock", "--resolution", str(res_path)],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE,
        stderr=subprocess.PIPE, cwd=SCRIPTS)
    client = DapClient(proc)
    try:
        init = client.request("initialize", {"adapterID": "stm32-dap"})
        assert init["body"]["supportsTerminateRequest"] is True
        assert client.request("attach", {"elf": "/tmp/fake.elf"})["success"] is True

        # Watch / Live Expression on a struct returns expandable variablesReference
        ev_struct = client.request("evaluate", {"expression": "drive", "context": "watch"})
        assert ev_struct["success"] is True
        assert ev_struct["body"]["type"] == "DriveState"
        assert ev_struct["body"]["namedVariables"] == 1
        assert ev_struct["body"]["variablesReference"] != 0
        kids = client.request("variables", {
            "variablesReference": ev_struct["body"]["variablesReference"]})
        assert [v["name"] for v in kids["body"]["variables"]] == ["kp"]

        # C-style debug.drive / drive->kp also resolve
        ev_alias = client.request("evaluate", {"expression": "debug.drive->kp", "context": "hover"})
        assert ev_alias["success"] is True
        assert ev_alias["body"]["variablesReference"] == 0

        # Watch on an array returns indexedVariables and supports start/count paging
        ev_arr = client.request("evaluate", {"expression": "wheels", "context": "watch"})
        assert ev_arr["success"] is True
        assert ev_arr["body"]["type"] == "int32_t[3]"
        assert ev_arr["body"]["indexedVariables"] == 3
        page = client.request("variables", {
            "variablesReference": ev_arr["body"]["variablesReference"],
            "filter": "indexed", "start": 1, "count": 2})
        assert [v["name"] for v in page["body"]["variables"]] == ["[1]", "[2]"]

        # Empty struct is preserved with variablesReference == 0
        ev_empty = client.request("evaluate", {"expression": "empty_s", "context": "watch"})
        assert ev_empty["success"] is True
        assert ev_empty["body"]["variablesReference"] == 0

        # Unknown expression fails cleanly
        ev_bad = client.request("evaluate", {"expression": "no.such.var", "context": "watch"})
        assert ev_bad["success"] is False

        # terminate request succeeds and exits cleanly
        term = client.request("terminate", {})
        assert term["success"] is True
    finally:
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            proc.kill()


def test_load_resolution_falls_back_to_catalog_when_debug_missing(monkeypatch):
    def fake_run(elf, mode):
        if mode == "--all-members":
            raise RuntimeError("symbol `debug` not found")
        return {
            "symbols": [{"name": "g_motor.rpm", "address": "0x20000100", "size": 4}],
            "roots": [{"name": "g_motor", "path": "g_motor", "kind": "struct",
                       "type": "Motor", "children": [
                           {"name": "rpm", "path": "g_motor.rpm", "children": []}]}],
        }
    monkeypatch.setattr(stm32_dap, "_run_elf_resolve", fake_run)
    res = stm32_dap.load_resolution("/tmp/no_debug.elf", None)
    assert res["symbols"][0]["name"] == "g_motor.rpm"
    assert res["tree"]["children"][0]["path"] == "g_motor"


def test_entry_value_does_not_default_zero_size_to_four():
    import io
    import types
    adapter = stm32_dap.Adapter(
        io.BytesIO(), io.BytesIO(),
        types.SimpleNamespace(elf=None, target=None, mock=True, resolution=None))
    adapter.target = stm32_dap.Target(stm32_dap.MockTarget(), True)
    assert adapter.entry_value({"meta": {"address": "0x20000000", "size": 0}}) == "(型不明)"

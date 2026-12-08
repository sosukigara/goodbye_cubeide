"""pytest: the memory write channel (sidecar side, no hardware).

Run with: PYTEST_DISABLE_PLUGIN_AUTOLOAD=1 python3 -m pytest tests/test_live_write.py -q

The AHB-AP only moves 32-bit words (pyOCD raises DebugError for 8/16/64-bit
transfers), so every request is served by a word read-modify-write. FakeTarget
deliberately offers no sub-word accessors: a test that passes here is proof the
channel never asked the bus for one.
"""
import io
import json
import os
import queue
import sys
import time

import pytest

sys.path.insert(0, os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "scripts"))
import live_write  # noqa: E402

BASE = 0x20001000
END = 0x20002000


class FakeTarget:
    """AHB-AP stand-in: dict-backed words, and it records any halt."""

    def __init__(self):
        self.mem = {}
        self.halted = False
        self.writes = 0
        self.calls = []

    def _check(self):
        if self.halted:
            raise AssertionError("target was halted")

    def read32(self, addr):
        self._check()
        self.calls.append(("read32", addr))
        return self.mem.get(addr, 0)

    def write32(self, addr, val):
        self._check()
        self.writes += 1
        self.calls.append(("write32", addr))
        self.mem[addr] = val & 0xFFFFFFFF


class FakeProbe:
    def __init__(self):
        self._target = FakeTarget()


def req(address="0x20001100", size=4, **kw):
    """A request as the host now sends it: the symbol's own extent included.

    The write is no longer fenced to DebugGlobal, so `base`/`symbolSize`
    describe the target itself. The defaults make a 4-byte variable at
    0x20001100, which is the common case and the one the sidecar sees most.
    """
    base = {"id": "r1", "op": "write", "address": address, "size": size,
            "value": "1287", "base": address, "symbolSize": size}
    base.update(kw)
    return base


def write_one(probe, **kw):
    """Drain a single request. -> result dict"""
    out = []
    q = queue.Queue()
    q.put(req(**kw))
    live_write.drain(q, probe, out.append)
    return out[0]


def seed(probe, addr, value):
    probe._target.mem[addr] = value & 0xFFFFFFFF


def test_write_reaches_memory_and_reads_back():
    probe = FakeProbe()
    out = []
    live_write.drain(queue.Queue(), probe, out.append)
    # nothing queued: no traffic
    assert out == []

    q = queue.Queue()
    q.put(req())
    live_write.drain(q, probe, out.append)
    assert probe._target.mem[0x20001100] == 1287
    assert out[0]["ok"] is True
    assert out[0]["readback"] == "0x00000507"
    assert "note" not in out[0]


def test_a_word_the_firmware_rewrites_is_a_success_not_a_failure():
    """The write transaction decides success. A live variable (a loop rate,
    a PID output) is recomputed microseconds later, so a differing readback
    is normal and must never be reported as a failed write."""
    class Rewriting(FakeProbe):
        class _t(FakeTarget):
            def read32(self, addr):
                self._check()
                return 0x2DD          # firmware already moved on

        def __init__(self):
            self._target = self._t()

    probe = Rewriting()
    out = []
    q = queue.Queue()
    q.put(req(value="805306368"))
    live_write.drain(q, probe, out.append)
    assert out[0]["ok"] is True
    assert out[0]["value"] == "0x30000000"
    assert out[0]["readback"] == "0x000002dd"
    assert "note" in out[0]


def test_write_never_halts_the_core():
    probe = FakeProbe()
    q = queue.Queue()
    q.put(req())
    live_write.drain(q, probe, lambda _r: None)
    assert probe._target.halted is False


@pytest.mark.parametrize("bad", [
    # "Out of range" now means "does not fit the symbol the host declared".
    {"address": "0x20001000", "base": "0x20001100", "symbolSize": 4},
    {"address": "0x200010ff", "size": 4, "base": "0x200010ff", "symbolSize": 1},
    {"symbolSize": 0},           # a symbol of no bytes is not a target
    {"op": "read"},              # only writes are routable
    {"size": 3},                 # no 24-bit member
    {"value": "not-a-number"},
    {"id": ""},
    {"base": "not-a-number"},    # the extent must be a number to be checked
])
def test_out_of_range_and_malformed_requests_are_refused(bad):
    probe = FakeProbe()
    out = []
    q = queue.Queue()
    q.put(req(**bad))
    live_write.drain(q, probe, out.append)
    assert out[0]["ok"] is False
    assert out[0]["error"]
    assert probe._target.writes == 0


def test_value_too_wide_for_the_symbol_is_refused():
    probe = FakeProbe()
    out = []
    q = queue.Queue()
    q.put(req(value="0x1FFFFFFFF"))
    live_write.drain(q, probe, out.append)
    assert out[0]["ok"] is False
    assert probe._target.writes == 0


def test_a_failing_write_does_not_stop_later_requests():
    class Boom(FakeProbe):
        class _t(FakeTarget):
            def write32(self, addr, val):
                raise RuntimeError("AHB-AP fault")

        def __init__(self):
            self._target = self._t()

    probe = Boom()
    out = []
    q = queue.Queue()
    q.put(req(id="a"))
    q.put({"garbage": True})
    q.put(req(id="b"))
    live_write.drain(q, probe, out.append)
    assert [r["id"] for r in out] == ["a", None, "b"]


def test_stdin_reader_feeds_the_queue():
    q = queue.Queue()
    stream = io.StringIO('{"id":"x","op":"write","address":"0x20001100","size":4,"value":"1"}\n'
                         "not json\n"
                         "\n")
    live_write.start_stdin_reader(q, stream)
    deadline = time.monotonic() + 2
    while q.empty() and time.monotonic() < deadline:
        time.sleep(0.01)
    assert q.get_nowait()["id"] == "x"


def test_result_line_is_machine_readable():
    """The host parses this exact prefix out of the sidecar's stdout."""
    line = f"{live_write.RESULT_PREFIX}" + json.dumps({"id": "r1", "ok": True})
    assert line.startswith("WRITE-RESULT ")
    assert json.loads(line[len(live_write.RESULT_PREFIX):])["ok"] is True


# ------------------------------------------------------- sub-word writes (D12)

def test_a_one_byte_write_at_the_start_of_a_word_keeps_the_other_three_bytes():
    probe = FakeProbe()
    seed(probe, 0x20001100, 0xAABBCCDD)
    result = write_one(probe, size=1, value="0x11")
    assert result["ok"] is True
    assert result["value"] == "0x11"
    assert result["readback"] == "0x11"      # the member's bytes, not the word
    assert probe._target.mem[0x20001100] == 0xAABBCC11
    assert probe._target.writes == 1


@pytest.mark.parametrize("offset, expect", [
    (0, 0xAABBCC11), (1, 0xAABB11DD), (2, 0xAA11CCDD), (3, 0x11BBCCDD)])
def test_a_one_byte_write_at_any_offset_keeps_its_neighbours(offset, expect):
    """drive.controller's sixteen bools sit at byte offsets 0..15 of their words."""
    probe = FakeProbe()
    seed(probe, 0x20001100, 0xAABBCCDD)
    result = write_one(probe, address=f"0x{0x20001100 + offset:x}", size=1, value="0x11")
    assert result["ok"] is True
    assert result["readback"] == "0x11"
    assert probe._target.mem[0x20001100] == expect


def test_a_two_byte_write_at_an_unaligned_address_keeps_its_neighbours():
    probe = FakeProbe()
    seed(probe, 0x20001100, 0xAABBCCDD)
    result = write_one(probe, address="0x20001101", size=2, value="0x1234")
    assert result["ok"] is True
    assert result["readback"] == "0x1234"
    assert probe._target.mem[0x20001100] == 0xAA1234DD
    assert probe._target.writes == 1


def test_an_eight_byte_write_spans_exactly_two_words():
    probe = FakeProbe()
    seed(probe, 0x20001100, 0x00000000)
    seed(probe, 0x20001104, 0xFFFFFFFF)
    result = write_one(probe, size=8, value="0x0105E2B6A4F00D2C")
    assert result["ok"] is True
    assert result["value"] == "0x0105e2b6a4f00d2c"
    assert result["readback"] == "0x0105e2b6a4f00d2c"
    assert probe._target.mem[0x20001100] == 0xA4F00D2C
    assert probe._target.mem[0x20001104] == 0x0105E2B6
    assert probe._target.writes == 2
    assert set(probe._target.mem) == {0x20001100, 0x20001104}


def test_an_unaligned_eight_byte_write_spans_three_words_and_keeps_the_outer_bytes():
    probe = FakeProbe()
    seed(probe, 0x20001100, 0xAAAAAAAA)
    seed(probe, 0x20001104, 0x00000000)
    seed(probe, 0x20001108, 0xBBBBBBBB)
    result = write_one(probe, address="0x20001101", size=8, value="0x0706050403020100")
    assert result["ok"] is True
    assert result["readback"] == "0x0706050403020100"
    assert probe._target.mem[0x20001100] == 0x020100AA
    assert probe._target.mem[0x20001104] == 0x06050403
    assert probe._target.mem[0x20001108] == 0xBBBBBB07
    assert probe._target.writes == 3


def test_each_word_is_read_immediately_before_it_is_written():
    """Partial words are read immediately before write; full words (keep == 0) skip read32."""
    probe = FakeProbe()
    seed(probe, 0x20001100, 0xAAAAAAAA)
    seed(probe, 0x20001104, 0x00000000)
    seed(probe, 0x20001108, 0xBBBBBBBB)
    write_one(probe, address="0x20001101", size=8, value="0x0706050403020100")
    assert probe._target.calls == [
        ("read32", 0x20001100), ("write32", 0x20001100),     # partial first word -> RMW
        ("write32", 0x20001104),                              # full middle word -> keep==0, no read32
        ("read32", 0x20001108), ("write32", 0x20001108),     # partial last word -> RMW
        ("read32", 0x20001100), ("read32", 0x20001104), ("read32", 0x20001108),  # readback
    ]


def test_aligned_eight_byte_write_skips_redundant_read32():
    probe = FakeProbe()
    write_one(probe, address="0x20001100", size=8, value="0x0000000200000001")
    assert probe._target.calls == [
        ("write32", 0x20001100),
        ("write32", 0x20001104),
        ("read32", 0x20001100), ("read32", 0x20001104),      # readback only
    ]


def test_a_narrow_unaligned_write_is_served_and_keeps_its_neighbours():
    """The word fence used to refuse this outright.

    With a fence one symbol wide, every 1- or 2-byte member straddles it — a
    byte at base occupies [base, base+4), so the word could never fit inside a
    one-byte fence and narrow writes were unreachable. The keep-mask is what
    makes them safe instead, so this asserts the neighbouring bytes survive.
    """
    probe = FakeProbe()
    seed(probe, 0x20001800, 0xAABBCCDD)
    out = []
    q = queue.Queue()
    q.put(req(address="0x20001801", size=1, value="0x1"))
    live_write.drain(q, probe, out.append)   # base not word-aligned
    assert out[0]["ok"] is True
    # little-endian 0xAABBCCDD with byte 1 set to 0x01; the other three
    # bytes are the neighbours the keep-mask has to preserve.
    assert probe._target.mem[0x20001800] == 0xAABB01DD


def test_a_write_that_does_not_fit_its_own_declared_symbol_is_refused():
    """The replacement check: the write has to fit the extent the host declared."""
    probe = FakeProbe()
    out = []
    q = queue.Queue()
    # Claims a 1-byte symbol at 0x20001801, then writes 4 bytes at it.
    q.put(req(address="0x20001801", size=4, value="0x1",
              base="0x20001801", symbolSize=1))
    live_write.drain(q, probe, out.append)
    assert out[0]["ok"] is False
    assert "does not fit" in out[0]["error"]
    assert probe._target.writes == 0
    assert probe._target.calls == []


def test_word_span_covers_every_member_shape():
    assert live_write.word_span(0x20001100, 1) == (0x20001100, 0, 1)
    assert live_write.word_span(0x20001101, 1) == (0x20001100, 1, 1)
    assert live_write.word_span(0x20001103, 2) == (0x20001100, 3, 2)
    assert live_write.word_span(0x20001100, 4) == (0x20001100, 0, 1)
    assert live_write.word_span(0x20001100, 8) == (0x20001100, 0, 2)
    assert live_write.word_span(0x20001101, 8) == (0x20001100, 1, 3)


# The host seeds the write prompt with the DECODED value and encodes it back to
# an integer before sending (src/live/poller.ts encodeWriteValue). These are the
# exact values that encoder produces for the real leaf kinds, pinned here so the
# two halves of the contract cannot drift apart silently. Before the encoder,
# 'true' was always refused and a whole-number float was stored as an integer.
ENCODER_OUTPUT = [
    ("uint32 1288", 4, 1288),
    ("int -1 as two's complement", 4, 4294967295),
    ("float 1.0f", 4, 1065353216),
    ("float -1.5f", 4, 3217031168),
    ("float 0.5f", 4, 1056964608),
    ("double 1.0", 8, 4607182418800017408),
    ("bool true", 1, 1),
    ("bool false", 1, 0),
    ("char[4] 'RUN'", 4, 5133650),
    ("enum MODE_FOLLOW", 4, 2),
]


@pytest.mark.parametrize("label,size,value", ENCODER_OUTPUT)
def test_encoder_output_is_accepted_and_fits_its_width(label, size, value):
    req = live_write.parse_request(
        {"id": "w1", "op": "write", "address": BASE + 4, "size": size,
         "value": str(value), "base": BASE + 4, "symbolSize": size},
        BASE + 4, size)
    assert req["value"] == value, label
    assert 0 <= req["value"] < (1 << (size * 8)), label


def test_bool_and_float_land_as_the_bits_the_user_asked_for():
    """The regression in one test: 'true' used to be refused outright, and 1.0f
    used to be stored as the integer 1 (reading back as 1.4e-45).

    The float is written one byte into the same 32-bit word as the bool, so
    this also proves the read-modify-write preserves its neighbour's byte.
    """
    target = FakeTarget()
    for addr, size, value in ((BASE + 4, 1, 1), (BASE + 5, 4, 1065353216)):
        parsed = live_write.parse_request(
            {"id": "w", "op": "write", "address": addr, "size": size,
             "value": str(value), "base": addr, "symbolSize": size}, addr, size)
        live_write.write_member(target, parsed["address"], parsed["size"],
                                parsed["value"])
    w0 = target.read32(BASE + 4)
    w1 = target.read32(BASE + 8)
    assert w0 & 0xFF == 1                               # the bool's own byte
    # The float spans two words (it starts one byte in), so rebuild its four
    # bytes little-endian rather than reading one word.
    fbits = ((w0 >> 8) & 0xFF) | (((w0 >> 16) & 0xFF) << 8) \
        | (((w0 >> 24) & 0xFF) << 16) | ((w1 & 0xFF) << 24)
    assert fbits == 1065353216                          # 1.0f, not the integer 1
    assert fbits != 1                                   # the exact failure


# ------------------------------------------------------- audit fix regressions

def test_bitfield_rmw_preserves_neighbouring_bits():
    probe = FakeProbe()
    seed(probe, 0x20001100, 0xFFFF00FF)
    # Write 4-bit field at bitOffset=8..11 to 0xA, leaving bits 0..7 and 12..31 intact.
    res = write_one(probe, address="0x20001100", size=4, value="10",
                    bitOffset=8, bitSize=4)
    assert res["ok"] is True
    assert res["readback"] == "0xa"
    assert probe._target.mem[0x20001100] == 0xFFFF0AFF
    # Out-of-range bitfield value is refused
    bad = write_one(probe, address="0x20001100", size=4, value="16",
                    bitOffset=8, bitSize=4)
    assert bad["ok"] is False


def test_string_write_allows_widths_up_to_64_bytes():
    probe = FakeProbe()
    # 12-byte string "HELLO" (little-endian bytes)
    raw = int.from_bytes(b"HELLO\x00" + b"\x00" * 6, "little")
    res = write_one(probe, address="0x20001100", size=12, value=str(raw), kind="string")
    assert res["ok"] is True
    assert probe._target.writes == 3
    # Non-string 12-byte write is still refused
    bad = write_one(probe, address="0x20001100", size=12, value="1")
    assert bad["ok"] is False


@pytest.mark.parametrize("bad_addr", ["0x08000000", "0x00000000", "0xE000ED0C", "0xE0000000"])
def test_sram_safety_fence_rejects_flash_and_scs(bad_addr):
    probe = FakeProbe()
    res = write_one(probe, address=bad_addr, size=4, value="1",
                    base=bad_addr, symbolSize=4)
    assert res["ok"] is False
    assert "fence" in res["error"]
    assert probe._target.writes == 0


def test_drain_bounds_requests_per_tick_and_leading_zero_decimal():
    probe = FakeProbe()
    q = queue.Queue(maxsize=64)
    for i in range(6):
        q.put(req(id=f"w{i}", value="010"))  # leading-zero decimal parsed base 10 -> 10
    out = []
    live_write.drain(q, probe, out.append, max_per_tick=4)
    assert len(out) == 4
    assert all(r["ok"] and r["value"] == "0x0000000a" for r in out)
    assert q.qsize() == 2
    live_write.drain(q, probe, out.append, max_per_tick=4)
    assert len(out) == 6
    assert q.empty()


def test_stdin_reader_emits_parse_error_and_calls_on_eof():
    q = queue.Queue(maxsize=16)
    eof_called = []
    stream = io.StringIO("not-json\n")
    t = live_write.start_stdin_reader(q, stream, on_eof=lambda: eof_called.append(True))
    t.join(timeout=2)
    assert eof_called == [True]
    out = []
    live_write.drain(q, FakeProbe(), out.append)
    assert len(out) == 1
    assert out[0]["ok"] is False
    assert "invalid JSON" in out[0]["error"]

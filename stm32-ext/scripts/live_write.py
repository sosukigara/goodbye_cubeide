#!/usr/bin/env python3
"""Memory write channel for the live sidecar.

The poll loop owns the single pyOCD session, so a second connection would
contend for the ST-LINK. Requests therefore arrive on stdin as JSON lines
and are executed *by the poll loop itself* (one tick of latency) — that
keeps every target access single-threaded and avoids locking the probe.

Defense in depth: the host resolves the target and declares its extent
(`base` / `symbolSize`) with the request, and this module re-checks that the
write fits inside it before touching the bus. That is the check that remains
now that the write is not confined to DebugGlobal: the sidecar is a separate
process, so it catches a request that does not match the symbol the host said
it was writing.

There is deliberately no check that the read-modify-write's 32-bit words stay
inside the extent. With a fence one symbol wide, every 1- or 2-byte member
straddles it — a byte at base occupies [base, base+4), so word_end > base+1
always — and the check would refuse every narrow write. The neighbouring bytes
in the covering word are preserved by the keep-mask in write_member instead,
and apply_write reads the member back to confirm the value landed.

Every bus transaction is a 32-bit word read or write. pyOCD's AHB-AP raises
DebugError("unsupported transfer size") for 8/16/64-bit accesses
(pyocd/coresight/dap.py APAccessMemoryInterface), so a 1/2/8-byte member
is spliced into the word(s) that contain it: the covering words are read,
the member's own bytes are replaced, and the rest of each word is written
back untouched. Aligned 4-byte writes overwrite the whole word directly
without a wasted read-modify-write read. Nothing here halts the core.
"""
import json
import queue
import sys
import threading

RESULT_PREFIX = "WRITE-RESULT "

# The width must be one the bus driver can move. The ADDRESS is no longer
# confined to DebugGlobal: the host sends the extent of the symbol it resolved
# and the write has to fit inside THAT (see parse_request).
_ALLOWED_WIDTHS = (1, 2, 4, 8)
MAX_STRING_WIDTH = 64

# The one AHB-AP transfer size a Cortex-M target implements (see the docstring).
WORD_BYTES = 4

# Cortex-M 32-bit physical address space upper bound (exclusive), plus default
# writable RAM safety fence (rejects Flash/boot < 0x10000000 and SCS/NVIC >= 0xE0000000).
_ADDR_SPACE_END = 1 << 32
_MIN_WRITABLE_ADDR = 0x10000000
_MAX_WRITABLE_ADDR = 0xE0000000


class WriteRequestError(Exception):
    """A request that must be refused without touching the bus."""

    def __init__(self, reason):
        super().__init__(reason)
        self.reason = reason


def _parse_int(text, what):
    if isinstance(text, int) and not isinstance(text, bool):
        return text
    if not isinstance(text, str):
        raise WriteRequestError(f"bad {what}: not a number")
    t = text.strip()
    try:
        low = t.lower()
        if low.startswith("0x") or low.startswith("+0x") or low.startswith("-0x"):
            return int(t, 16)
        return int(t, 10)
    except ValueError as e:
        raise WriteRequestError(f"bad {what}: {text!r}") from e


def word_span(address, size):
    """(word_base, byte_offset, word_count) for a member of `size` bytes at `address`.

    byte_offset is where the member starts inside the first word (0..3); word_count is
    how many 32-bit words it touches, the last one possibly only in part. This is what
    makes an unaligned 1-byte member (drive.controller's bools sit at every offset
    0..15) addressable at all.
    """
    word_base = address - (address % WORD_BYTES)
    byte_offset = address - word_base
    word_count = (byte_offset + size + WORD_BYTES - 1) // WORD_BYTES
    return word_base, byte_offset, word_count


def _validate_size(size, kind):
    if isinstance(size, bool) or not isinstance(size, int):
        raise WriteRequestError(f"bad size: {size!r}")
    if kind == "string":
        if not (1 <= size <= MAX_STRING_WIDTH):
            raise WriteRequestError(
                f"bad string size: {size!r} (must be 1..{MAX_STRING_WIDTH} bytes)")
        return
    if size not in _ALLOWED_WIDTHS:
        raise WriteRequestError(
            f"bad size: {size!r} (a member must be "
            f"{' or '.join(str(w) for w in _ALLOWED_WIDTHS)} bytes)")


def _validate_bitfield(bit_offset, bit_size, size):
    if bit_offset is None and bit_size is None:
        return None, None
    if (isinstance(bit_offset, bool) or not isinstance(bit_offset, int)
            or isinstance(bit_size, bool) or not isinstance(bit_size, int)):
        raise WriteRequestError(
            f"bad bitfield spec: bitOffset={bit_offset!r}, bitSize={bit_size!r}")
    if bit_offset < 0 or bit_size < 1 or bit_offset + bit_size > size * 8:
        raise WriteRequestError(
            f"bitfield [{bit_offset}+{bit_size}) does not fit in {size * 8} bits")
    return bit_offset, bit_size


def parse_request(raw, base, size_of_symbol):
    """Validate one request object. Raises WriteRequestError on refusal."""
    if not isinstance(raw, dict):
        raise WriteRequestError("not an object")
    req_id = raw.get("id")
    if not isinstance(req_id, str) or req_id == "":
        raise WriteRequestError("missing id")
    if raw.get("op") != "write":
        raise WriteRequestError("unsupported op")
    address = _parse_int(raw.get("address"), "address")
    kind = raw.get("kind")
    if kind is not None and not isinstance(kind, str):
        raise WriteRequestError(f"bad kind: {kind!r}")
    size = raw.get("size", 4)
    _validate_size(size, kind)
    bit_offset, bit_size = _validate_bitfield(
        raw.get("bitOffset"), raw.get("bitSize"), size)
    value = _parse_int(raw.get("value"), "value")
    if size_of_symbol <= 0:
        raise WriteRequestError(f"symbol extent {size_of_symbol} is not a size")
    if base < 0 or address < 0 or address + size > _ADDR_SPACE_END:
        raise WriteRequestError(
            f"address 0x{address:x}+{size} is outside the 32-bit address space")
    if address < _MIN_WRITABLE_ADDR or address + size > _MAX_WRITABLE_ADDR:
        raise WriteRequestError(
            f"address 0x{address:x}+{size} is outside writable RAM fence "
            f"[0x{_MIN_WRITABLE_ADDR:08x}, 0x{_MAX_WRITABLE_ADDR:08x})")
    if not (base <= address and address + size <= base + size_of_symbol):
        raise WriteRequestError(
            f"address 0x{address:x}+{size} does not fit the declared symbol "
            f"[0x{base:x}, 0x{base + size_of_symbol:x})")
    bits = bit_size if bit_size is not None else size * 8
    if not 0 <= value < (1 << bits):
        raise WriteRequestError(f"value {value} does not fit in {bits} bits")
    parsed = {"id": req_id, "address": address, "size": size, "value": value}
    if kind is not None:
        parsed["kind"] = kind
    if bit_offset is not None:
        parsed["bitOffset"] = bit_offset
        parsed["bitSize"] = bit_size
    return parsed


def _backend(probe):
    """PyocdProbe wraps the pyOCD target; a mock probe is its own backend."""
    return getattr(probe, "_target", probe)


def read_member(be, address, size, bit_offset=None, bit_size=None):
    """The member's own bytes (or bitfield), little-endian, out of covering words."""
    word_base, byte_offset, word_count = word_span(address, size)
    if byte_offset == 0 and size == WORD_BYTES:
        val = int(be.read32(word_base)) & 0xFFFFFFFF
    else:
        raw = 0
        for i in range(word_count):
            raw |= (int(be.read32(word_base + WORD_BYTES * i)) & 0xFFFFFFFF) << (32 * i)
        val = (raw >> (8 * byte_offset)) & ((1 << (8 * size)) - 1)
    if bit_offset is not None and bit_size is not None:
        return (val >> bit_offset) & ((1 << bit_size) - 1)
    return val


def write_member(be, address, size, value, bit_offset=None, bit_size=None):
    """Write the member's bytes (or bitfield), preserving neighbouring bits on partial words.

    Full-word overwrites (keep == 0) skip the unnecessary read-modify-write read.
    Partial words and bitfields read each covering word immediately before
    writing it back so neighbouring bytes/bits are preserved.
    """
    word_base, byte_offset, word_count = word_span(address, size)
    if bit_offset is None and bit_size is None and byte_offset == 0 and size == WORD_BYTES:
        be.write32(word_base, value & 0xFFFFFFFF)
        return
    if bit_offset is not None and bit_size is not None:
        total_shift = 8 * byte_offset + bit_offset
        width_mask = (1 << bit_size) - 1
    else:
        total_shift = 8 * byte_offset
        width_mask = (1 << (8 * size)) - 1
    masked_value = value & width_mask
    shifted = masked_value << total_shift
    member_bits = width_mask << total_shift
    for i in range(word_count):
        word_addr = word_base + WORD_BYTES * i
        keep = ~(member_bits >> (32 * i)) & 0xFFFFFFFF
        part = (shifted >> (32 * i)) & 0xFFFFFFFF
        if keep == 0:
            be.write32(word_addr, part)
        else:
            current = int(be.read32(word_addr)) & 0xFFFFFFFF
            be.write32(word_addr, (current & keep) | part)


def apply_write(probe, req):
    """Perform the AHB-AP write and read it back. No halt."""
    addr, size, val = req["address"], req["size"], req["value"]
    kind = req.get("kind")
    _validate_size(size, kind)
    bit_offset, bit_size = _validate_bitfield(
        req.get("bitOffset"), req.get("bitSize"), size)
    if (isinstance(addr, bool) or not isinstance(addr, int)
            or addr < _MIN_WRITABLE_ADDR or addr + size > _MAX_WRITABLE_ADDR):
        raise WriteRequestError(f"bad address: {addr!r}")
    bits = bit_size if bit_size is not None else size * 8
    if isinstance(val, bool) or not isinstance(val, int) or not (0 <= val < (1 << bits)):
        raise WriteRequestError(f"value {val!r} does not fit in {bits} bits")
    be = _backend(probe)
    write_member(be, addr, size, val, bit_offset=bit_offset, bit_size=bit_size)
    got = read_member(be, addr, size, bit_offset=bit_offset, bit_size=bit_size)
    hex_digits = size * 2 if bit_size is None else max(1, (bit_size + 3) // 4)
    result = {"id": req["id"], "ok": True, "address": f"0x{addr:08x}",
              "value": f"0x{val:0{hex_digits}x}", "readback": f"0x{got:0{hex_digits}x}"}
    if got != val:
        result["note"] = "readback differs (firmware is rewriting this word)"
    return result


def start_stdin_reader(requests, stream=None, on_eof=None):
    """Background thread: JSON lines on stdin -> requests queue. Daemon.

    Guards against UnicodeDecodeError/OSError, forwards malformed JSON as
    parse-error entries so the host gets an immediate WRITE-RESULT error instead
    of timing out, and invokes `on_eof()` when a non-TTY stream closes.
    """
    stream = stream if stream is not None else sys.stdin

    def _enqueue(item):
        try:
            requests.put(item, block=False)
        except queue.Full:
            pass

    def _run():
        try:
            for line in stream:
                line = line.strip()
                if line == "":
                    continue
                try:
                    _enqueue(json.loads(line))
                except json.JSONDecodeError as e:
                    _enqueue({"_parse_error": f"invalid JSON: {e}"})
        except (UnicodeDecodeError, OSError) as e:
            _enqueue({"_parse_error": f"stdin read error: {e}"})
        finally:
            if on_eof is not None:
                try:
                    is_tty = bool(getattr(stream, "isatty", lambda: False)())
                except Exception:  # noqa: BLE001
                    is_tty = False
                if not is_tty:
                    on_eof()

    t = threading.Thread(target=_run, daemon=True, name="write-stdin")
    t.start()
    return t


def drain(requests, probe, emit, max_per_tick=4):
    """Run up to `max_per_tick` queued requests. Called from the poll loop. Never raises."""
    processed = 0
    while max_per_tick is None or processed < max_per_tick:
        try:
            raw = requests.get_nowait()
        except queue.Empty:
            return
        processed += 1
        if isinstance(raw, dict) and "_parse_error" in raw:
            emit({"id": "", "ok": False, "error": str(raw["_parse_error"])})
            continue
        try:
            req = parse_request(raw, _parse_int(raw.get("base"), "base"),
                                _parse_int(raw.get("symbolSize"), "symbolSize"))
            result = apply_write(probe, req)
        except WriteRequestError as e:
            result = {"id": raw.get("id") if isinstance(raw, dict) else "",
                      "ok": False, "error": e.reason}
        except Exception as e:  # noqa: BLE001 - a bad write must not kill polling
            result = {"id": raw.get("id") if isinstance(raw, dict) else "",
                      "ok": False, "error": f"{type(e).__name__}: {e}"}
        emit(result)

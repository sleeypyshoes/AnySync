from __future__ import annotations
import sys


def _mac_windows(pid: int) -> int | None:
    """
    How many windows a process has on a Mac, put away in the Dock or full screen elsewhere too (None if it can't be told).
    A Mac's browser runs on when its last window is closed, so its process says nothing.
    """
    import ctypes
    from ctypes import byref, c_double, c_int, c_long, c_uint32, c_void_p
    try:
        graphics = ctypes.CDLL("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics")
        core = ctypes.CDLL("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
        graphics.CGWindowListCopyWindowInfo.restype, graphics.CGWindowListCopyWindowInfo.argtypes = c_void_p, [c_uint32, c_uint32]
        core.CFArrayGetCount.restype, core.CFArrayGetCount.argtypes = c_long, [c_void_p]
        core.CFArrayGetValueAtIndex.restype, core.CFArrayGetValueAtIndex.argtypes = c_void_p, [c_void_p, c_long]
        core.CFDictionaryGetValue.restype, core.CFDictionaryGetValue.argtypes = c_void_p, [c_void_p, c_void_p]
        core.CFNumberGetValue.argtypes = [c_void_p, c_int, c_void_p]
        core.CFRelease.argtypes = [c_void_p]

        def number(info: int, name: str) -> float:
            out, key = c_double(), c_void_p.in_dll(graphics, name)
            value = core.CFDictionaryGetValue(info, key)
            return out.value if value and core.CFNumberGetValue(value, 13, byref(out)) else -1.0      # 13: as a double

        found = graphics.CGWindowListCopyWindowInfo(0, 0)
        if not found:
            return None
        infos = [core.CFArrayGetValueAtIndex(found, i) for i in range(core.CFArrayGetCount(found))]
        # On its ordinary layer, and seen: a browser keeps others that never are. 60 kB is no window anybody could use
        count = sum(1 for i in infos if number(i, "kCGWindowOwnerPID") == pid and number(i, "kCGWindowLayer") == 0
                    and number(i, "kCGWindowAlpha") > 0 and number(i, "kCGWindowMemoryUsage") > 60_000)
        core.CFRelease(found)
        return count
    except (OSError, AttributeError, ValueError):
        return None


def dump(pid):
    import ctypes
    from ctypes import byref, c_double, c_int, c_long, c_uint32, c_void_p, c_char_p
    g = ctypes.CDLL("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics"); c = ctypes.CDLL("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
    g.CGWindowListCopyWindowInfo.restype = c_void_p; g.CGWindowListCopyWindowInfo.argtypes = [c_uint32, c_uint32]
    c.CFArrayGetCount.restype = c_long; c.CFArrayGetCount.argtypes = [c_void_p]
    c.CFArrayGetValueAtIndex.restype = c_void_p; c.CFArrayGetValueAtIndex.argtypes = [c_void_p, c_long]
    c.CFCopyDescription.restype = c_void_p; c.CFCopyDescription.argtypes = [c_void_p]
    c.CFStringGetCString.argtypes = [c_void_p, c_char_p, c_long, c_uint32]
    f = g.CGWindowListCopyWindowInfo(0, 0)
    for i in range(c.CFArrayGetCount(f)):
        b = ctypes.create_string_buffer(9000); c.CFStringGetCString(c.CFCopyDescription(c.CFArrayGetValueAtIndex(f, i)), b, 9000, 0x08000100)
        t = b.value.decode()
        if f"kCGWindowOwnerPID = {pid};" in t: print("     ", " ".join(t.split()))


def screens():
    import ctypes
    class Rect(ctypes.Structure):
        _fields_ = [(n, ctypes.c_double) for n in ("x", "y", "width", "height")]
    graphics = ctypes.CDLL("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics")
    graphics.CGDisplayBounds.restype, graphics.CGDisplayBounds.argtypes = Rect, [ctypes.c_uint32]
    ids, count = (ctypes.c_uint32 * 16)(), ctypes.c_uint32()
    graphics.CGGetActiveDisplayList(16, ids, ctypes.byref(count))
    return [(int(r.x), int(r.y), int(r.width), int(r.height)) for r in (graphics.CGDisplayBounds(i) for i in ids[:count.value])]


print("0.0   windows", _mac_windows(int(sys.argv[1])), "screens", screens()); dump(int(sys.argv[1]))

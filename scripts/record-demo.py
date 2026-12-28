#!/usr/bin/env python3
"""Records a real session against a generated fixture and renders it.

  python3 scripts/record-demo.py <empty-folder-on-a-CoW-disk> docs/media

Writes demo.cast (asciinema v2), demo.gif, scan.png. What you see is the
program's own output through a pseudo-terminal; nothing is typed in by hand.
Needs Pillow and ffmpeg.
"""
import codecs, fcntl, json, os, pty, re, select, struct, subprocess, sys, termios, time
from PIL import Image, ImageDraw, ImageFont

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
home, out = os.path.abspath(sys.argv[1]), os.path.abspath(sys.argv[2])
COLS, ROWS = 104, 46
os.makedirs(out, exist_ok=True)
subprocess.run(["node", f"{ROOT}/scripts/fixture.js", home, "--scale", "4"], check=True, stdout=subprocess.DEVNULL)
env = {"PATH": os.environ["PATH"], "HOME": home, "DEADWEIGHTS_HOME": f"{home}/.dw", "TERM": "xterm-256color", "FORCE_COLOR": "1"}
events, clock = [], 0.0

def emit(text, dt=0.0):
    global clock
    clock += dt
    events.append((round(clock, 3), text))

def prompt(cmd):
    emit("\x1b[32m$\x1b[0m ", 0.4)
    for ch in cmd:
        emit(ch, 0.045)
    emit("\r\n", 0.35)

def run(args, keys=(), hold=1.5):
    """keys: (wait-for-text, bytes to send, pause before sending)"""
    pid, fd = pty.fork()
    if pid == 0:
        os.execvpe("node", ["node", f"{ROOT}/bin/deadweights.js", *args], env)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", ROWS, COLS, 0, 0))
    keys, seen, last = list(keys), "", time.time()
    dec = codecs.getincrementaldecoder("utf8")("replace")
    while True:
        r, _, _ = select.select([fd], [], [], 0.05)
        if r:
            try:
                data = os.read(fd, 65536)
            except OSError:
                break
            if not data:
                break
            now = time.time()
            text = dec.decode(data)
            emit(text, min(now - last, 0.8))
            last, seen = now, seen + text
        elif keys and keys[0][0] in seen:
            _, send, pause = keys.pop(0)
            seen = ""
            emit("", pause)
            os.write(fd, send)
            last = time.time()
    os.waitpid(pid, 0)
    emit("", hold)

prompt("npx deadweights"); run([], hold=5)
emit("\x1b[2J\x1b[H")
prompt("npx deadweights reclaim")
nav = [("Selected", b" ", 1.0), ("Selected", b"\x1b[B", .35), ("Selected", b" ", .35), ("Selected", b"\x1b[B", .35), ("Selected", b" ", .35), ("Selected", b"\x1b[B", .35), ("Selected", b" ", .5), ("Selected", b"\r", 1.3)]
run(["reclaim"], nav + [("Go ahead?", b"y\r", 2.0)], hold=4)
prompt("npx deadweights undo"); run(["undo"], [("Go ahead?", b"y\r", 1.5)], hold=4)

with open(f"{out}/demo.cast", "w") as f:
    f.write(json.dumps({"version": 2, "width": COLS, "height": ROWS, "title": "deadweights"}) + "\n")
    for t, s in events:
        f.write(json.dumps([t, "o", s], ensure_ascii=False) + "\n")

# A terminal just big enough for the escapes this program uses.
class Term:
    def __init__(self): self.g = [[(" ", 0, False, False)] * COLS for _ in range(ROWS)]; self.x = self.y = 0; self.st = (0, False, False)
    def nl(self):
        self.y += 1
        if self.y >= ROWS: self.g.pop(0); self.g.append([(" ", 0, False, False)] * COLS); self.y = ROWS - 1
    def feed(self, s):
        for m in re.finditer(r"\x1b\[([\d;?]*)([A-Za-z])|(.|\n)", s, re.S):
            a, c, ch = m.groups()
            if ch == "\r": self.x = 0
            elif ch == "\n": self.nl()
            elif ch:
                if self.x >= COLS: self.x = 0; self.nl()
                self.g[self.y][self.x] = (ch, *self.st); self.x += 1
            elif c == "A": self.y = max(0, self.y - int(a or 1))
            elif c == "G": self.x = int(a or 1) - 1
            elif c == "H": self.x = self.y = 0
            elif c == "K": self.g[self.y][self.x:] = [(" ", 0, False, False)] * (COLS - self.x)
            elif c == "J":
                if a == "2": self.g = [[(" ", 0, False, False)] * COLS for _ in range(ROWS)]
                else:
                    self.g[self.y][self.x:] = [(" ", 0, False, False)] * (COLS - self.x)
                    for r in range(self.y + 1, ROWS): self.g[r] = [(" ", 0, False, False)] * COLS
            elif c == "m":
                col, b, d = self.st
                for v in (int(v or 0) for v in a.split(";")):
                    if v == 0: col, b, d = 0, False, False
                    elif v == 1: b = True
                    elif v == 2: d = True
                    else: col = v
                self.st = (col, b, d)

FS, CW, LH, PAD = 15, 9, 20, 18
def find_font(names, candidates):
    listed = subprocess.run(["fc-list", ":", "file"], capture_output=True, text=True).stdout
    for name in names:
        for line in listed.splitlines():
            p = line.split(":")[0].strip()
            if p.endswith(name):
                return p, 0
    for p, index in candidates:
        if os.path.exists(p):
            return p, index
    raise SystemExit(f"no monospace font found; tried {names} and {[p for p, _ in candidates]}")
reg_p, reg_i = find_font(["DejaVuSansMono.ttf"], [("/System/Library/Fonts/Menlo.ttc", 0), ("/System/Library/Fonts/Monaco.ttf", 0)])
bold_p, bold_i = find_font(["DejaVuSansMono-Bold.ttf"], [("/System/Library/Fonts/Menlo.ttc", 1), (reg_p, reg_i)])
reg = ImageFont.truetype(reg_p, FS, index=reg_i); bold = ImageFont.truetype(bold_p, FS, index=bold_i)
COL = {0: (222, 226, 232), 31: (255, 123, 114), 32: (105, 205, 130), 33: (229, 185, 87), 36: (110, 200, 220)}
def draw(t, rows=ROWS):
    im = Image.new("RGB", (COLS * CW + 2 * PAD, rows * LH + 2 * PAD), (24, 27, 34)); d = ImageDraw.Draw(im)
    for y in range(rows):
        for x, (ch, c, b, dim) in enumerate(t.g[y]):
            if ch != " ":
                rgb = COL.get(c, COL[0])
                if dim: rgb = tuple(int(v * .62 + 12) for v in rgb)
                d.text((PAD + x * CW, PAD + y * LH), ch, font=bold if b else reg, fill=rgb)
    return im

fps, t, i, frames = 10, Term(), 0, 0
enc = subprocess.Popen(["ffmpeg", "-loglevel", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{COLS*CW+2*PAD}x{ROWS*LH+2*PAD}", "-r", str(fps), "-i", "-",
  "-filter_complex", "split[a][b];[a]palettegen=max_colors=32[p];[b][p]paletteuse=dither=none", f"{out}/demo.gif"], stdin=subprocess.PIPE)
im, shot = draw(t), False
while frames / fps <= clock:
    dirty = False
    while i < len(events) and events[i][0] <= frames / fps:
        if events[i][1].startswith("\x1b[2J") and not shot:
            used = max(y for y in range(ROWS) if any(c[0] != " " for c in t.g[y])) + 1
            draw(t, used).save(f"{out}/scan.png"); shot = True
        if events[i][1]: t.feed(events[i][1]); dirty = True
        i += 1
    if dirty: im = draw(t)
    enc.stdin.write(im.tobytes()); frames += 1
enc.stdin.close(); enc.wait()
print(f"{frames / fps:.0f} s recorded")

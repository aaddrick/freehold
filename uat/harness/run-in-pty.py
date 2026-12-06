"""Run a command in a pseudo-terminal for tests (Node has no built-in pty).

usage: python3 run-in-pty.py ROWS COLS -- CMD [ARGS...]

The child's terminal output is copied to stdout and our stdin is fed to the
terminal as keystrokes, so "\\x03" is Ctrl-C. We exit with the child's exit
code (128+N if it died from signal N). On SIGTERM we kill the child's whole
process group.
"""
import errno, fcntl, os, pty, select, signal, struct, sys, termios

rows, cols = int(sys.argv[1]), int(sys.argv[2])
argv = sys.argv[4:] if sys.argv[3] == "--" else sys.argv[3:]

pid, fd = pty.fork()
if pid == 0:
    fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
    try:
        os.execvp(argv[0], argv)
    finally:
        os._exit(127)


def kill_child(*_):
    try:
        os.killpg(pid, signal.SIGKILL)  # pty.fork made the child a session (and group) leader
    except OSError:
        pass
    sys.exit(143)


signal.signal(signal.SIGTERM, kill_child)
stdin_open = True
status = None
while True:
    watch = [fd] + ([0] if stdin_open else [])
    ready, _, _ = select.select(watch, [], [], 0.05)
    if fd in ready:
        try:
            data = os.read(fd, 65536)
        except OSError as e:
            if e.errno != errno.EIO:
                raise
            data = b""
        if data:
            os.write(1, data)
        elif status is None:
            _, status = os.waitpid(pid, 0)
    if 0 in ready:
        data = os.read(0, 4096)
        if data:
            os.write(fd, data)
        else:
            stdin_open = False
    if status is None:
        done, st = os.waitpid(pid, os.WNOHANG)
        if done:
            status = st
    if status is not None:
        # Drain what's left (descendants may still hold the terminal open, so don't wait for EOF).
        while select.select([fd], [], [], 0.05)[0]:
            try:
                data = os.read(fd, 65536)
            except OSError:
                break
            if not data:
                break
            os.write(1, data)
        break

if os.WIFSIGNALED(status):
    sys.exit(128 + os.WTERMSIG(status))
sys.exit(os.WEXITSTATUS(status))

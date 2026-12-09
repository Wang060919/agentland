#!/usr/bin/env python3
"""One interactive shell on a real terminal, for the owner (the Terminal tab of the workbench).

The agent service starts this with `docker exec -i` and keeps its pipes: what the shell prints comes out of
stdout as it is; what the owner types comes in on stdin as one JSON object per line:
    {"d": "<base64 of the keys>"}      {"r": [columns, rows]}
When stdin closes (the service went away, or the tab was closed for long enough) the shell is hung up on.
"""
import base64, fcntl, json, os, pty, select, signal, struct, sys, termios


def main():
    pid, fd = pty.fork()
    if pid == 0:
        os.environ["TERM"] = "xterm-256color"
        try:
            os.chdir("/work")
        except OSError:
            pass
        os.execvp("bash", ["bash", "--rcfile", "/opt/agentland/bashrc", "-i"])

    def resize(cols, rows):
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))

    resize(100, 30)
    stdin, out, pending = sys.stdin.buffer.fileno(), sys.stdout.buffer, b""
    while True:
        try:
            ready, _, _ = select.select([fd, stdin], [], [])
        except InterruptedError:
            continue
        if fd in ready:
            try:
                data = os.read(fd, 65536)
            except OSError:
                data = b""
            if not data:
                break  # the shell ended (exit, or it was killed)
            out.write(data)
            out.flush()
        if stdin in ready:
            chunk = os.read(stdin, 65536)
            if not chunk:
                break
            pending += chunk
            while b"\n" in pending:
                line, pending = pending.split(b"\n", 1)
                try:
                    m = json.loads(line)
                    if "d" in m:
                        os.write(fd, base64.b64decode(m["d"]))
                    elif "r" in m:
                        resize(max(20, min(400, int(m["r"][0]))), max(5, min(200, int(m["r"][1]))))
                except (ValueError, TypeError, OSError):
                    continue
    try:
        os.kill(pid, signal.SIGHUP)
    except OSError:
        pass


if __name__ == "__main__":
    main()

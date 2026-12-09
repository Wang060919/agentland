// How a deployed model is kept in its box. The model and the code around it come from a seller, so the
// process that runs them gets as little as possible:
//
//   seatbelt (macOS)   the kernel sandbox around a long-running process: no network at all (or only its own
//                      port on localhost, for llama.cpp's server), nothing written outside its scratch folder,
//                      the user's home and other volumes unreadable except the model itself. The GPU (Metal)
//                      still works, so a Mac serves models at full speed.
//   docker (Linux)     a container: read-only root, all capabilities dropped, no new privileges, memory and
//                      process limits, an unprivileged user. See cloud/engines/*.mjs for the exact flags.
//
// Either way the process starts with an empty environment: none of the platform's keys reach it.
import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import net from "node:net";
import path from "node:path";

/** A binary on PATH, resolved through symlinks (Homebrew links into its Cellar), or null. */
export function which(bin) {
  for (const d of (process.env.PATH ?? "").split(path.delimiter)) {
    const f = path.join(d, bin);
    if (d && existsSync(f)) return realpathSync(f);
  }
  return null;
}

export const hasSeatbelt = () => process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");

/** Is the Docker daemon answering? */
export function hasDocker() {
  const docker = which("docker");
  if (!docker) return false;
  try { return !!execFileSync(docker, ["info", "--format", "{{.ServerVersion}}"], { timeout: 6000, stdio: ["ignore", "pipe", "ignore"] }).toString().trim(); } catch { return false; }
}

/** Is this image already here? A cold start must not wait for a download. */
export function hasImage(image) {
  const docker = which("docker");
  if (!docker) return false;
  try { execFileSync(docker, ["image", "inspect", "--format", "{{.Id}}", image], { timeout: 6000, stdio: "ignore" }); return true; } catch { return false; }
}

/**
 * Who a container runs as: the cloud's own (non-root) user, so it can read the uploads it keeps private (0600);
 * never root — a cloud running as root still starts its containers as nobody.
 */
export const containerUser = () => (process.getuid && process.getuid() !== 0 ? `${process.getuid()}:${process.getgid()}` : "65534:65534");

/** A free TCP port on localhost (closed again before it is handed out; the engine binds it right after). */
export function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

/**
 * The seatbelt profile for one deployed model.
 * @param {object} p
 * @param {string[]} p.readable   the only places under /Users (and other private trees) it may read: the model, its runtime
 * @param {string} p.scratch      the only place it may write
 * @param {number|null} [p.port]  null: no network at all. A port: it may listen on localhost:<port>, and nothing else
 */
export function modelProfile({ readable = [], scratch, port = null }) {
  // the kernel checks real paths: on macOS /var and /tmp are links into /private, so a rule must name where they lead
  const real = p => { try { return realpathSync(p); } catch { return p; } };
  scratch = real(scratch);
  readable = readable.map(real);
  const q = s => JSON.stringify(s);
  return `(version 1)
(allow default)
(deny network*)
${port ? `(allow network-bind (local ip "localhost:${port}"))\n(allow network-inbound (local ip "localhost:${port}"))` : ""}
(deny file-write*)
(allow file-write* (subpath ${q(scratch)}) (literal "/dev/null") (literal "/dev/stdout") (literal "/dev/stderr") (literal "/dev/dtracehelper") (subpath "/dev/fd"))
(deny file-read* (subpath "/Users") (subpath "/Volumes") (subpath "/home") (subpath "/private/var/root") (subpath "/Library/Keychains"))
(allow file-read-metadata)
(allow file-read* (subpath ${q(scratch)}) ${readable.map(r => `(subpath ${q(r)})`).join(" ")})
(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd.xpc") (global-name "com.apple.security.agent"))`;
}

/** Keep the last lines a process wrote, to explain a failed start without keeping everything. */
export function tailBuffer(max = 60) {
  const lines = [];
  let partial = "";
  return {
    push(chunk) {
      const parts = (partial + String(chunk)).split(/\r?\n/);
      partial = parts.pop() ?? "";
      for (const line of parts) if (line.trim()) { lines.push(line.slice(0, 400)); if (lines.length > max) lines.shift(); }
    },
    lines: () => [...lines, ...(partial.trim() ? [partial.slice(0, 400)] : [])],
  };
}

// The owner's side of the agent's workspace and computer, over HTTP: what the workbench next to the chat is made
// of (the web app's agent/workbench). Owner only: a customer has no files here and no computer.
//
//   GET  /work/list       ?session=&dir=                  one folder: [{ name, type, bytes, mtime }]
//   GET  /work/files      ?session=&limit=                every file, newest first (to @ a file)
//   GET  /work/file       ?session=&path=[&offset=&length=]   a file's bytes; never opened by the browser as a page
//   GET  /work/original   ?session=&path=                 what a file was before the agent changed it
//   GET  /work/changes    ?session=                       the files the agent changed in this conversation
//   POST /work/write      { session, path, text | base64 }
//   POST /work/mkdir | /work/remove   { session, path }   ·   POST /work/move { session, from, to }
//   GET  /computer        ?session=                       is there one, is it running, what is left running on it
//   POST /computer/wake | /computer/sleep | /computer/rebuild   { session }
//   GET  /computer/stream ?session=&watch=log|term|screen event stream: the agent's commands as they run, the
//                                                         owner's own terminal, or the browser's live picture
//   POST /computer/terminal { session, data?, size? }     what the owner types; the size of their terminal
//   POST /computer/control  { session, who }              the owner takes the browser ("owner"), or hands it back ("agent")
//   POST /computer/screen   { session, input }            their mouse and keyboard, while they have it
//   GET  /computer/jobs/output ?session=&job=   ·   POST /computer/jobs/stop { session, job }
//   POST /computer/preview  { session, port, path? }  → { url }
//
// A web app the computer serves is shown at an address of its own, p-<token>.<preview host>, which this service
// answers on the same port. It is another site to the browser than our pages and than this service, so what the
// agent built (or fetched) runs there without the owner's sign-in in reach, and cannot ask this service for
// anything. Whoever has the address can look: it is as secret as its 32 hexadecimal digits.
//   AGENT_PREVIEW_HOST   where previews are, when this service is not on localhost: a name every p-….<name>
//                        resolves to this service (a wildcard DNS entry), optionally with http(s):// and a port
import http from "node:http";
import net from "node:net";
import { imageType } from "./attachments.mjs";
import { isConversationId } from "./workspace.mjs";

export const WORKBENCH_LIMITS = { write: 12_000_000, part: 4_000_000, whole: 20_000_000, frameBacklog: 1_500_000 };
const THIS_MACHINE = new Set(["localhost", "127.0.0.1", "[::1]"]);
const PREVIEW_NAME = /^p-([0-9a-f]{32})\.([a-z0-9.-]+)$/;
const hostOf = req => /^(\[[0-9a-f:]+\]|[a-z0-9.-]+)(?::(\d{1,5}))?$/i.exec(String(req.headers.host ?? ""));
/** No room for one more computer on the site (agent/pools.mjs): said in both languages, with how long to wait. */
const busyOf = error => (error?.zh ? { zh: error.zh, en: error.en, retryAfter: error.retryAfter } : {});

/** AGENT_PREVIEW_HOST as { scheme, host, port } (null: previews are on localhost, on this service's own port). */
export function previewOptions(env = {}, log = console.warn) {
  const text = String(env.AGENT_PREVIEW_HOST ?? "").trim().split(/\s/)[0];
  if (!text) return null;
  const m = /^(?:(https?):\/\/)?((?:[a-z0-9-]+\.)*[a-z0-9-]+)(?::(\d{1,5}))?\/?$/i.exec(text);
  if (!m) { log(`[workbench] AGENT_PREVIEW_HOST="${text}" is not a host name like preview.example.com, so previews stay on localhost`); return null; }
  const host = m[2].toLowerCase();
  return { scheme: m[1]?.toLowerCase() ?? (host === "localhost" || host.endsWith(".localhost") ? "http" : "https"), host, port: m[3] ?? null };
}

/** The preview a request is for, by the host name it was sent to (p-<token>.<preview host>); null for every other request. */
export function previewTokenOf(req, preview = null) {
  const host = hostOf(req)?.[1].toLowerCase();
  const m = host && PREVIEW_NAME.exec(host);
  return m && m[2] === (preview?.host ?? "localhost") ? m[1] : null;
}

const escapeHtml = s => String(s).replace(/[&<>"']/g, ch => `&#${ch.charCodeAt(0)};`);
/** Shown in the Preview tab while nothing answers yet: it looks again by itself. */
const waitingPage = (port, detail) => `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="refresh" content="2"><title>Preview</title>
<style>html,body{height:100%;margin:0}body{display:grid;place-items:center;font:14px/1.6 system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;color:#57534e;background:#faf7f2}
main{text-align:center;padding:24px}b{display:block;font-size:15px;color:#292524;margin-bottom:4px}i{display:inline-block;width:8px;height:8px;border-radius:50%;background:#d97706;margin-right:8px;animation:p 1.2s ease-in-out infinite}
small{display:block;margin-top:10px;color:#a8a29e}@keyframes p{50%{opacity:.25}}</style></head><body><main>
<b><i></i>端口 ${port} 还没有应答 · Nothing is answering on port ${port} yet</b>
这个页面会自己重新加载。服务没启动的话，让 Agent 再启动一次。<br>This page reloads by itself. If the server is not running, ask the agent to start it again.
<small>${escapeHtml(detail)}</small></main></body></html>`;

/**
 * @param {object} p
 * @param {object|null} p.brain   agent/brain.mjs: its files (agent/files.mjs) and computers (agent/computer.mjs)
 * @param {object} p.auth         agent/auth.mjs
 * @param {{ scheme: string, host: string, port: string|null }|null} [p.preview]   previewOptions()
 */
export function createWorkbench({ brain, auth, preview = null, recheckMs = 20_000, limits = WORKBENCH_LIMITS }) {
  const files = () => brain?.files ?? null, computers = () => brain?.computers ?? null;
  const problem = (status, error, message) => Object.assign(new Error(message ?? error), { status, code: error });
  /** A failure of a file or of the computer, as an HTTP answer. */
  function refuse(error) {
    if (error.status) return error;
    const code = error.code;
    const [status, name] = code === "ENOENT" ? [404, "not_found"] : code === "EFBIG" ? [413, "too_large"] : code === "EEXIST" ? [409, "already_there"]
      : code === "NO_COMPUTER" ? [503, "no_computer"] : error.link ? [403, "not_allowed"] : [400, "cannot_do"];
    return problem(status, name, String(error.message ?? error).split("\n")[0].slice(0, 400));
  }
  const sessionOf = value => { const id = String(value || "owner"); if (!isConversationId(id)) throw problem(400, "bad_session"); return id; };
  const needFiles = () => files() ?? (() => { throw problem(503, "no_workspace", "this agent keeps no files"); })();
  const needComputers = () => computers() ?? (() => { throw problem(503, "no_computer", "there is no computer for the agent on this server"); })();

  // ── previews: an address of their own ─────────────────────────────────────────────────────────

  /** The preview a request is for, by the name it was sent to; null for every other request. */
  const previewToken = req => previewTokenOf(req, preview);
  /** The address of a preview, as the owner's browser reaches it. */
  function previewUrl(token, req, at = "/") {
    const where = `/${String(at ?? "").replace(/^\/+/, "")}`;
    if (preview) return `${preview.scheme}://p-${token}.${preview.host}${preview.port ? `:${preview.port}` : ""}${where}`;
    // not set: this service is on the owner's own machine, and every browser takes *.localhost for that machine
    const m = hostOf(req);
    if (!m || !THIS_MACHINE.has(m[1].toLowerCase())) throw problem(503, "no_preview_host", "previews need an address of their own here: whoever runs this service sets AGENT_PREVIEW_HOST");
    return `http://p-${token}.localhost${m[2] ? `:${m[2]}` : ""}${where}`;
  }
  /** Request headers as the app in the computer should see them: asked for at its own port, by its own pages. */
  function toApp(headers, target) {
    const out = { ...headers }, local = `localhost:${target.port}`, was = String(headers.host ?? "");
    const mine = new RegExp(`^https?://${was.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=/|$)`, "i");
    out.host = local;
    out["x-forwarded-host"] = was; out["x-forwarded-proto"] = preview?.scheme ?? "http";
    if (typeof out.origin === "string") out.origin = out.origin.replace(mine, `http://${local}`);
    if (typeof out.referer === "string") out.referer = out.referer.replace(mine, `http://${local}`);
    out["x-al-port"] = String(target.port); out["x-al-key"] = target.key;
    delete out.authorization; // nothing of ours belongs in there, whoever sent it
    return out;
  }
  /** Answer headers as the owner's browser should get them: showable in our pages' frame, and in no other site's. */
  function fromApp(headers, target) {
    const out = { ...headers };
    delete out["x-frame-options"];
    const own = [`http://localhost:${target.port}`, `http://127.0.0.1:${target.port}`];
    if (typeof out.location === "string") { const at = own.find(o => out.location.startsWith(o)); if (at) out.location = out.location.slice(at.length) || "/"; }
    // the app's own policies stay, except who may frame it: that is ours to say (several policies arrive joined by commas)
    const policies = [out["content-security-policy"]].flat().filter(v => typeof v === "string").flatMap(v => v.split(","))
      .map(p => p.split(";").filter(d => !/^\s*frame-ancestors(\s|$)/i.test(d)).join(";").trim()).filter(Boolean);
    out["content-security-policy"] = [...policies, `frame-ancestors ${auth.pages?.().join(" ") || "'none'"}`];
    // the address is the key to the preview: it is not told to the sites the app links to
    out["referrer-policy"] ??= "same-origin";
    return out;
  }
  const text = (res, status, message, headers = {}) => { res.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", ...headers }); res.end(message); };

  /** Whatever the computer serves on the previewed port, passed on. */
  async function servePreview(req, res, token) {
    let target;
    try { target = await computers()?.previewTarget(token) ?? null; }
    catch (error) { return text(res, 503, error.zh ? `${error.zh}\n${error.en}` : `The agent's computer could not be started: ${String(error.message).slice(0, 300)}`); }
    if (!target) return text(res, 404, "This preview is no longer there. Ask the agent to show it again.\n这个预览已经不在了，让 Agent 再打开一次。");
    const up = http.request({ host: "127.0.0.1", port: target.hostPort, method: req.method, path: req.url, headers: toApp(req.headers, target) }, answer => {
      if (answer.statusCode === 502 && answer.headers["x-al-door"] && /text\/html/.test(String(req.headers.accept ?? ""))) {
        // nothing listens on the port yet (the door's own answer): a page that waits, where a page was asked for
        const chunks = [];
        answer.on("data", c => { if (chunks.length < 8) chunks.push(c); });
        answer.on("end", () => { res.writeHead(502, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; frame-ancestors ${auth.pages?.().join(" ") || "'none'"}` }); res.end(waitingPage(target.port, Buffer.concat(chunks).toString("utf8").slice(0, 200))); });
        return;
      }
      res.writeHead(answer.statusCode ?? 502, answer.statusMessage, fromApp(answer.headers, target));
      answer.pipe(res);
    });
    up.on("error", error => { if (res.headersSent) res.destroy(); else text(res, 502, `The agent's computer did not answer (${error.code || error.message}).`); });
    res.on("close", () => up.destroy());
    req.pipe(up);
  }

  /** A WebSocket (a dev server's hot reload) to a preview: the connection is handed over as it is. Nothing else here upgrades. */
  function upgrade(req, socket, head) {
    const token = previewToken(req);
    socket.on("error", () => {});
    if (!token || !computers()) return void socket.destroy();
    computers().previewTarget(token).then(target => {
      if (!target) return void socket.destroy();
      const up = net.connect(target.hostPort, "127.0.0.1", () => {
        const lines = Object.entries(toApp(req.headers, target)).flatMap(([k, v]) => (Array.isArray(v) ? v : [v]).map(one => `${k}: ${one}`));
        up.write(`${req.method} ${req.url} HTTP/1.1\r\n${lines.join("\r\n")}\r\n\r\n`);
        if (head?.length) up.write(head);
        socket.pipe(up);
        up.pipe(socket);
      });
      // A socket an HTTP server hands over stays half open when the other side is done, so each end is closed
      // here: the browser's when it has said its last, the computer's with it; what the app sent last still arrives.
      up.on("error", () => socket.destroy());
      up.on("close", () => socket.end());
      socket.on("end", () => socket.end());
      socket.on("close", () => up.destroy());
    }, () => socket.destroy());
  }

  // ── event streams ─────────────────────────────────────────────────────────────────────────────

  /**
   * An event stream that `start` feeds: it gets `write(message)` and returns how to stop (or a promise of that).
   * Like the chat's stream it is checked again as it goes, and ends once the owner is no longer the owner.
   */
  function stream(req, res, common, start) {
    res.writeHead(200, { ...common, "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", connection: "keep-alive" });
    res.write(": connected\n\n");
    let off = null, ended = false;
    const write = m => { if (!ended) res.write(`data: ${JSON.stringify(m)}\n\n`); };
    const stop = () => { if (ended) return; ended = true; clearInterval(beat); try { off?.(); } catch { /* already stopped */ } off = null; };
    const beat = setInterval(async () => {
      const still = await auth.authorize(req).catch(() => ({ ok: false }));
      if (ended) return;
      if (still.ok && still.role === "owner") return void res.write(": ping\n\n");
      stop(); // first, so nothing is written to a closed stream
      res.end();
    }, recheckMs);
    res.on("close", stop);
    Promise.resolve().then(() => start(write)).then(
      fn => { if (ended) { try { fn?.(); } catch { /* nothing to stop */ } } else off = fn ?? null; },
      error => { write({ t: "error", code: error.code === "NO_COMPUTER" ? "no_computer" : error.zh ? error.code : "failed", message: String(error?.message ?? error).split("\n")[0].slice(0, 300), ...busyOf(error) }); stop(); res.end(); });
  }

  // ── the routes ────────────────────────────────────────────────────────────────────────────────

  /**
   * Answer a /work or /computer request. The service has already let the request in and found the owner.
   * @returns {Promise<boolean>} false when the address is not one of these
   */
  async function route({ req, res, url, owner, common, send, readJson }) {
    const at = url.pathname, GET = req.method === "GET", POST = req.method === "POST";
    if (!at.startsWith("/work/") && at !== "/computer" && !at.startsWith("/computer/")) return false;
    if (owner?.role !== "owner") { send(403, { error: "owner_only" }); return true; }
    const q = name => url.searchParams.get(name) ?? "";
    try {
      // ── the workspace's files
      if (GET && at === "/work/list") {
        const id = sessionOf(q("session")), dir = q("dir");
        return send(200, { dir: dir.replace(/^\/+|\/+$/g, ""), entries: await needFiles().list(id, dir) }), true;
      }
      if (GET && at === "/work/files") {
        const id = sessionOf(q("session")), limit = Math.max(1, Math.min(1000, Number(q("limit")) || 300));
        return send(200, { files: await needFiles().recent(id, limit) }), true;
      }
      if (GET && at === "/work/file") {
        const id = sessionOf(q("session")), rel = q("path"), f = needFiles();
        const part = url.searchParams.has("offset") || url.searchParams.has("length");
        let body, size, mtime = null;
        if (part) {
          const r = await f.readPart(id, rel, { offset: Math.max(0, Number(q("offset")) || 0), length: Math.max(0, Math.min(limits.part, Number(q("length")) || limits.part)) });
          body = r.buf; size = r.size; mtime = r.mtime;
        } else { body = await f.read(id, rel, { max: limits.whole }); size = body.length; }
        const name = rel.split("/").pop() || "file", type = !part && imageType(name) || null;
        // pictures are shown; anything else is data for the page's own viewers, never a page of this site
        res.writeHead(200, {
          ...common, "content-type": type ?? "application/octet-stream", "cache-control": "no-store", "content-security-policy": "default-src 'none'; sandbox",
          "x-file-size": String(size), ...(mtime && { "x-file-mtime": String(Math.round(mtime)) }), "access-control-expose-headers": "x-file-size, x-file-mtime",
          ...(type ? {} : { "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}` }),
        });
        return res.end(body), true;
      }
      if (GET && at === "/work/original") {
        const id = sessionOf(q("session")), original = brain?.original?.(id, q("path").replace(/^\/+/, ""));
        return send(200, { changed: original !== undefined, original: original ?? null }), true;
      }
      if (GET && at === "/work/changes") return send(200, { files: brain?.changedFiles?.(sessionOf(q("session"))) ?? [] }), true;
      if (POST && at.startsWith("/work/")) {
        const body = await readJson(req, at === "/work/write" ? Math.ceil(limits.write * 1.34) + 10_000 : undefined), id = sessionOf(body.session), f = needFiles();
        if (at === "/work/write") {
          const rel = String(body.path ?? "");
          if (!rel.replace(/[\\/.]/g, "")) throw problem(400, "path_required");
          if (typeof body.text !== "string" && typeof body.base64 !== "string") throw problem(400, "content_required");
          const data = typeof body.text === "string" ? Buffer.from(body.text, "utf8") : Buffer.from(body.base64, "base64");
          if (data.length > limits.write) throw problem(413, "too_large", `a file put here can have up to ${limits.write / 1e6} MB`);
          return send(200, await f.write(id, rel, data)), true;
        }
        if (at === "/work/mkdir") return send(200, await f.mkdir(id, String(body.path ?? ""))), true;
        if (at === "/work/remove") return send(200, await f.remove(id, String(body.path ?? ""))), true;
        if (at === "/work/move") return send(200, await f.move(id, String(body.from ?? ""), String(body.to ?? ""))), true;
        return send(404, { error: "not_found" }), true;
      }

      // ── the computer
      if (GET && at === "/computer") {
        const id = sessionOf(q("session")), c = computers();
        if (!c) return send(200, { available: false, why: "there is no computer for the agent on this server", state: "none", jobs: [], control: { who: "agent", reason: null }, network: "none" }), true;
        return send(200, { ...(await c.status(id)), ...c.describe() }), true;
      }
      if (GET && at === "/computer/stream") {
        const id = sessionOf(q("session")), watch = q("watch"), c = needComputers();
        if (watch === "log") return stream(req, res, common, write => c.followLog(id, d => write({ t: "log", d }))), true;
        if (watch === "term") return stream(req, res, common, async write => { const off = await c.terminal(id, m => write(m.exit ? { t: "exit" } : { t: "term", d: m.d })); write({ t: "ready" }); return off; }), true;
        if (watch === "screen") {
          return stream(req, res, common, async write => {
            // a picture nobody has room for is left out; the next one shows the same page, a moment later
            const offScreen = await c.watchScreen(id, m => { if (m.t !== "frame" || res.writableLength < limits.frameBacklog) write(m); });
            write({ t: "control", ...c.controlOf(id) });
            const offControl = c.onControl(id, control => write({ t: "control", ...control }));
            write({ t: "ready" });
            return () => { offScreen(); offControl(); };
          }), true;
        }
        throw problem(400, "bad_watch", "watch is one of log, term, screen");
      }
      if (GET && at === "/computer/jobs/output") {
        const id = sessionOf(q("session")), c = needComputers();
        let out;
        try { out = c.jobOutput(id, q("job"), 20_000); } catch (error) { throw problem(404, "not_found", error.message); }
        return send(200, { job: out.job.id, output: out.output }), true;
      }
      if (POST && at.startsWith("/computer/")) {
        const body = await readJson(req, at === "/computer/terminal" ? 300_000 : undefined), id = sessionOf(body.session), c = needComputers();
        if (at === "/computer/wake") { await c.ensure(id); return send(200, { ...(await c.status(id)), ...c.describe() }), true; }
        if (at === "/computer/sleep") { await c.stop(id); return send(200, { ...(await c.status(id)), ...c.describe() }), true; }
        // a new machine from the image: what was installed on the old one is gone, the workspace's files stay
        if (at === "/computer/rebuild") { await c.remove(id); return send(200, { ...(await c.status(id)), ...c.describe() }), true; }
        if (at === "/computer/terminal") return send(200, { ok: c.terminalInput(id, { data: typeof body.data === "string" ? body.data : undefined, size: Array.isArray(body.size) ? body.size.slice(0, 2) : undefined }) }), true;
        if (at === "/computer/control") {
          if (body.who !== "owner" && body.who !== "agent") throw problem(400, "bad_who", "who is owner or agent");
          return send(200, c.setControl(id, body.who)), true;
        }
        if (at === "/computer/screen") {
          const r = await c.screenInput(id, body.input);
          return send(r.ok ? 200 : r.error === "not_in_control" ? 409 : 400, r), true;
        }
        if (at === "/computer/jobs/stop") {
          let job;
          try { job = await c.stopJob(id, String(body.job ?? "")); } catch (error) { throw problem(404, "not_found", error.message); }
          return send(200, { ok: true, job: job.id }), true;
        }
        if (at === "/computer/preview") {
          const token = c.preview(id, body.port); // throws for what is not a port
          return send(200, { url: previewUrl(token, req, body.path), port: Number(body.port) }), true;
        }
      }
      return send(404, { error: "not_found" }), true;
    } catch (error) {
      if (res.headersSent) { res.end(); return true; }
      const r = refuse(error);
      send(r.status, { error: r.code, message: r.message, ...busyOf(r) });
      return true;
    }
  }

  return { route, previewToken, previewUrl, servePreview, upgrade };
}

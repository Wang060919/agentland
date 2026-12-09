// Inside the agent's computer: the one door through which a web app it serves can be looked at from outside.
//
// The container publishes this port only, to the machine the agent service runs on. The service says which of the
// computer's own ports a request is for (x-al-port) and proves it is the service (x-al-key, made for this
// container when it was created); everything else is turned away. So a dev server may listen on localhost only,
// on whatever port it likes, and still be shown in the workbench's Preview tab.
import http from "node:http";
import net from "node:net";

const KEY = process.env.AL_PROXY_KEY || "", PORT = Number(process.env.AL_PROXY_PORT || 7000);
const target = req => {
  const port = Number(req.headers["x-al-port"]);
  return KEY && req.headers["x-al-key"] === KEY && Number.isInteger(port) && port > 0 && port < 65536 && port !== PORT ? port : null;
};
const forwarded = headers => { const h = { ...headers }; delete h["x-al-port"]; delete h["x-al-key"]; return h; };
// "localhost" with both families tried: Vite and friends listen on ::1, most others on 127.0.0.1
const at = port => ({ host: "localhost", port, autoSelectFamily: true });

const server = http.createServer((req, res) => {
  const port = target(req);
  if (!port) { res.writeHead(403, { "content-type": "text/plain" }).end("not for you"); return; }
  const up = http.request({ ...at(port), method: req.method, path: req.url, headers: forwarded(req.headers) }, answer => {
    res.writeHead(answer.statusCode ?? 502, answer.statusMessage, answer.headers);
    answer.pipe(res);
  });
  up.on("error", error => {
    // its own answer, not the app's: the service shows a page that waits for the app instead
    if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain; charset=utf-8", "x-al-door": "no-answer" });
    res.end(`Nothing answers on port ${port} of the agent's computer yet (${error.code || error.message}).`);
  });
  req.pipe(up);
});
// WebSockets (hot reload): hand the connection over as it is
server.on("upgrade", (req, socket, head) => {
  const port = target(req);
  if (!port) return void socket.destroy();
  const up = net.connect(at(port), () => {
    const lines = Object.entries(forwarded(req.headers)).flatMap(([k, v]) => (Array.isArray(v) ? v : [v]).map(one => `${k}: ${one}`));
    up.write(`${req.method} ${req.url} HTTP/1.1\r\n${lines.join("\r\n")}\r\n\r\n`);
    if (head?.length) up.write(head);
    socket.pipe(up);
    up.pipe(socket);
  });
  // a socket the HTTP server hands over stays half open when the other side is done: both ends are closed here
  up.on("error", () => socket.destroy());
  up.on("close", () => socket.end());
  socket.on("error", () => up.destroy());
  socket.on("end", () => socket.end());
  socket.on("close", () => up.destroy());
});
server.listen(PORT, "0.0.0.0", () => console.log(`agentland: preview door on ${PORT}`));

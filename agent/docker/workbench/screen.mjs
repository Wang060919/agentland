// Inside the agent's computer: the browser, and a live picture of it for the owner (the workbench's Browser tab).
//
// There is one Chromium per computer, started here the first time anything needs it and left running. Two things
// attach to it over the DevTools protocol on localhost: the Playwright MCP server, through which the agent drives
// it, and this program, which sends the owner what the agent's current tab looks like and, when the owner takes
// over, passes their mouse and keyboard on. Which of the two may act is decided outside (agent/computer.mjs):
// this program does what it is told.
//
// The agent service starts it with `docker exec -i` and keeps its pipes. One JSON object per line, both ways:
//   out  {t:"ready"}  {t:"page", url, title, tabs:[{index, url, title, current}]}  {t:"frame", d:<base64 jpeg>, w, h}
//        {t:"error", message}
//   in   {t:"watch", on}  {t:"mouse", type, x, y, button, buttons, clickCount, modifiers}  {t:"wheel", x, y, dx, dy}
//        {t:"key", type:"down"|"up", key, code, keyCode, text, modifiers}  {t:"text", text}
//        {t:"nav", url}  {t:"back"}  {t:"forward"}  {t:"reload"}  {t:"tab", index}  {t:"newtab", url?}  {t:"close", index}
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { chromium } from "playwright-core";

const CDP = "http://127.0.0.1:9222", HOME = process.env.HOME || "/home/agent";
const SIZE = { width: 1280, height: 800 }, FRAME_MS = 90;
const say = m => process.stdout.write(`${JSON.stringify(m)}\n`);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const alive = () => fetch(`${CDP}/json/version`).then(r => r.ok, () => false);

async function launch() {
  if (await alive()) return;
  // No sandbox of Chromium's own: it needs privileges this container was created without. The container is the sandbox.
  const child = spawn("chromium", [
    "--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage", "--hide-scrollbars",
    "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=9222", `--user-data-dir=${HOME}/.browser`,
    `--window-size=${SIZE.width},${SIZE.height}`, "--no-first-run", "--no-default-browser-check", "--password-store=basic",
    "--disable-features=Translate,MediaRouter,OptimizationHints", `--lang=${process.env.AL_BROWSER_LANG || "en-US"}`, "about:blank",
  ], { detached: true, stdio: "ignore" });
  child.unref();
  for (let i = 0; i < 200 && !(await alive()); i++) await sleep(100);
  if (!(await alive())) throw new Error("the browser did not start");
}

await launch();
const browser = await chromium.connectOverCDP(CDP);
const context = browser.contexts()[0] ?? await browser.newContext();
/** The tab the owner is shown: the one that was opened or went somewhere last. */
let shown = null, session = null, watching = false, lastFrame = 0;

async function describe() {
  const pages = context.pages();
  const tabs = await Promise.all(pages.map(async (p, index) => ({ index, url: p.url(), title: await p.title().catch(() => ""), current: p === shown })));
  say({ t: "page", url: shown?.url() ?? "", title: tabs.find(t => t.current)?.title ?? "", tabs });
}
const cast = s => s.send("Page.startScreencast", { format: "jpeg", quality: 55, maxWidth: SIZE.width, maxHeight: SIZE.height, everyNthFrame: 1 }).catch(() => {});

async function show(page) {
  if (page === shown) return describe();
  const old = session;
  shown = page; session = null;
  if (old) { await old.send("Page.stopScreencast").catch(() => {}); await old.detach().catch(() => {}); }
  if (!page) return describe();
  const mine = await context.newCDPSession(page).catch(() => null);
  if (!mine || shown !== page) return; // closed meanwhile, or another tab took over
  session = mine;
  mine.on("Page.screencastFrame", async frame => {
    const wait = FRAME_MS - (Date.now() - lastFrame);
    if (wait > 0) await sleep(wait); // the page is not asked for its next frame until this one is acknowledged
    lastFrame = Date.now();
    if (watching && session === mine) say({ t: "frame", d: frame.data, w: frame.metadata.deviceWidth, h: frame.metadata.deviceHeight });
    mine.send("Page.screencastFrameAck", { sessionId: frame.sessionId }).catch(() => {});
  });
  await page.bringToFront().catch(() => {});
  if (watching) await cast(mine);
  await describe();
}
function track(page) {
  page.on("framenavigated", frame => { if (frame === page.mainFrame()) (page === shown ? describe() : show(page)).catch(() => {}); });
  page.on("load", () => { if (page === shown) describe().catch(() => {}); });
  page.on("close", () => { (page === shown ? show(context.pages().at(-1) ?? null) : describe()).catch(() => {}); });
}
for (const page of context.pages()) track(page);
context.on("page", page => { track(page); show(page).catch(() => {}); });
await show(context.pages().at(-1) ?? await context.newPage());

/** What the owner types in the address bar: an address, or else something to search for. */
function address(text) {
  const t = String(text ?? "").trim();
  if (!t) return "about:blank";
  if (/^[a-z][a-z0-9+.-]*:/i.test(t)) return t;
  if (/^(localhost|[\w-]+(\.[\w-]+)+)(:\d+)?(\/.*)?$/i.test(t)) return `${/^localhost/i.test(t) ? "http" : "https"}://${t}`;
  return `https://www.bing.com/search?q=${encodeURIComponent(t)}`;
}
const KEY_TEXT = { Enter: "\r", Tab: "\t" };

async function take(m) {
  if (m.t === "watch") {
    watching = !!m.on;
    if (session) await (watching ? cast(session) : session.send("Page.stopScreencast").catch(() => {}));
    if (watching) await describe();
    return;
  }
  if (m.t === "tab") { const page = context.pages()[m.index]; if (page) await show(page); return; }
  if (m.t === "newtab") { const page = await context.newPage(); await show(page); if (m.url) await page.goto(address(m.url), { waitUntil: "commit" }); return; }
  if (m.t === "close") { const pages = context.pages(); if (pages.length > 1 && pages[m.index]) await pages[m.index].close(); return; }
  if (!shown || !session) return;
  const modifiers = Number(m.modifiers) || 0;
  switch (m.t) {
    case "mouse": await session.send("Input.dispatchMouseEvent", { type: m.type, x: m.x, y: m.y, button: m.button ?? "none", buttons: m.buttons ?? 0, clickCount: m.clickCount ?? 0, modifiers }); break;
    case "wheel": await session.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: m.x, y: m.y, deltaX: m.dx ?? 0, deltaY: m.dy ?? 0, modifiers }); break;
    case "key": {
      // a key that types something carries its text, so the page gets the character too (as a real keyboard does)
      const plain = !(modifiers & 6), text = m.type === "down" && plain ? KEY_TEXT[m.key] ?? (typeof m.text === "string" && m.text.length === 1 ? m.text : undefined) : undefined;
      await session.send("Input.dispatchKeyEvent", { type: m.type === "up" ? "keyUp" : text ? "keyDown" : "rawKeyDown", key: m.key, code: m.code, windowsVirtualKeyCode: m.keyCode, nativeVirtualKeyCode: m.keyCode, modifiers, ...(text && { text, unmodifiedText: text }) });
      break;
    }
    case "text": if (m.text) await session.send("Input.insertText", { text: String(m.text).slice(0, 20_000) }); break;
    case "nav": await shown.goto(address(m.url), { waitUntil: "commit" }); break;
    case "back": await shown.goBack({ waitUntil: "commit" }); break;
    case "forward": await shown.goForward({ waitUntil: "commit" }); break;
    case "reload": await shown.reload({ waitUntil: "commit" }); break;
    default: break;
  }
}

const lines = createInterface({ input: process.stdin });
lines.on("line", line => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  take(m).catch(error => say({ t: "error", message: String(error?.message || error).split("\n")[0].slice(0, 300) }));
});
lines.on("close", () => process.exit(0)); // the browser stays: it was started on its own
say({ t: "ready" });

// HTTP front for the canary auditor.
//   GET  /audits           { sets: [...committed probe sets], audits: [...newest first] }
//   POST /audit            { listingId? }  → runs one audit now (omit id = auditor picks)
//   GET  /health
import http from "node:http";
import { DEMO_WORDS } from "../providers/index.mjs";

/** Probe prompts phrased like real buyer requests, so a provider can't tell probes apart. */
export function wordlinkProbes(count = 8) {
  const templates = [
    w => `请用英文单词 ${w} 造一个自然、适合英语考试复习的例句。`,
    w => `Give me one example sentence using "${w}".`,
    w => `用 ${w} 造个英语句子，适合口语练习。`,
    w => `帮我用 ${w} 写一个例句，我明天考英语。`,
  ];
  const words = [...DEMO_WORDS].sort(() => Math.random() - 0.5).slice(0, count);
  return words.map((w, i) => ({ prompt: templates[i % templates.length](w) }));
}

export function createAuditorService(auditor) {
  const handler = async (req, res) => {
    const send = (code, body) => {
      res.writeHead(code, { "content-type": "application/json", "access-control-allow-origin": "*", "access-control-allow-headers": "content-type" });
      res.end(JSON.stringify(body, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
    };
    try {
      const url = new URL(req.url, "http://auditor");
      if (req.method === "OPTIONS") return send(204, {});
      if (req.method === "GET" && url.pathname === "/health") return send(200, { ok: true });
      if (req.method === "GET" && url.pathname === "/audits") return send(200, { sets: auditor.status(), audits: [...auditor.audits].reverse().slice(0, 30) });
      if (req.method === "POST" && url.pathname === "/audit") {
        let raw = "";
        for await (const chunk of req) raw += chunk;
        const { listingId } = JSON.parse(raw || "{}");
        return send(200, await auditor.auditOnce(listingId || undefined));
      }
      return send(404, { error: "not_found" });
    } catch (error) {
      return send(500, { error: error.message });
    }
  };
  return { handler };
}

export function listen(handler, port, host) {
  const server = http.createServer(handler);
  return new Promise(resolve => server.listen(port, host, () => resolve(server)));
}

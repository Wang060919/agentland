// The message the owner signs with Ed25519 to sign in to their agent.
//
// The page and the service each build it locally from the same fields. The page never signs opaque
// text sent by a server, so nothing pretending to be the agent service can trick the owner into
// signing something else. Signing proves ownership; it moves no money and grants no permission to spend.
//
// No imports: this file is bundled directly into the web app.

/**
 * @param {{ site: string, address: string, ledgerId?: string, exchange?: string, agentId: string, nonce: string, issuedAt: string, expiresAt: string }} p
 * `site` is the origin of the page (e.g. http://localhost:5180); `address` is the lowercase `al_...` account ID.
 */
export function signInMessage({ site, address, ledgerId, exchange, agentId, nonce, issuedAt, expiresAt }) {
  const url = new URL(site);
  const id = String(ledgerId ?? exchange ?? "agentland-alipay-v1").toLowerCase();
  return [
    `${url.host} wants you to sign in with your AgentLand account:`,
    address,
    "",
    `Sign in to manage AgentLand agent #${agentId}. This moves no money and gives no permission to spend.`,
    "",
    `URI: ${url.origin}`,
    "Version: 1",
    `Ledger: ${id}`,
    `Nonce: ${nonce}`,
    `Issued At: ${issuedAt}`,
    `Expiration Time: ${expiresAt}`,
    "Resources:",
    `- agentland:agent:${id}:${agentId}`,
  ].join("\n");
}

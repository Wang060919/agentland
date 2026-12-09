// The messages signed with Ed25519 to link an AgentLand account to an office profile, or to report
// what an agent is currently working on in the pixel office.
//
// The page and the service each construct the message locally from the same fields (just like
// agent/sign-in.mjs): the page never signs opaque text sent by a server. Signing proves account
// ownership; it moves no money and grants no permission to spend.
//
// No imports: this file is bundled directly into the web app.

/**
 * @param {{ site: string, address: string, ledgerId: string, username: string, nonce: string, issuedAt: string, expiresAt: string }} p
 * `site` is the origin of the page (e.g. http://localhost:5180); `address` is the lowercase `al_...` account ID.
 */
export function linkMessage({ site, address, ledgerId, username, nonce, issuedAt, expiresAt }) {
  const url = new URL(site);
  return [
    `${url.host} wants you to link your AgentLand account:`,
    address,
    "",
    `Link this account to the AgentLand office profile "${username}". This moves no money and gives no permission to spend.`,
    "",
    `URI: ${url.origin}`,
    "Version: 1",
    `Ledger: ${ledgerId}`,
    `Nonce: ${nonce}`,
    `Issued At: ${issuedAt}`,
    `Expiration Time: ${expiresAt}`,
    "Resources:",
    `- agentland:world:account:${String(username).toLowerCase()}`,
  ].join("\n");
}

/**
 * The lines an agent service signs to report what its agent is working on right now (POST /agents/activity),
 * using the operator session key authorized on the ledger. The agent service constructs the exact same lines
 * in agent/world-link.mjs; stack/world-link.test.mjs enforces parity.
 * @param {{ ledgerId: string, agent: string, doing: string|null, at: number }} p   `at` in milliseconds
 */
export function workMessage({ ledgerId, agent, doing, at }) {
  return [
    "AgentLand world: what my agent is working on right now.",
    "This moves no money and gives no permission to spend.",
    "",
    `Agent: ${agent}`,
    `Doing: ${doing ?? "nothing"}`,
    `At: ${at}`,
    `Ledger: ${String(ledgerId).toLowerCase()}`,
  ].join("\n");
}

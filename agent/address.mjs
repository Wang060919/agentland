// The address of a service the agent calls, as it is right now.
//
// The stack starts the agent before the auditor (the auditor needs the gateway, and the agent's own service has
// to be up first), so what the agent is given may be a function that is asked each time instead of a string
// that was read too early. No auditor at all is a real answer too: tests run without one.
/** @param {string | null | undefined | (() => string | null | undefined)} v  @returns {string | null} without a trailing slash */
export const addressOf = v => {
  const url = typeof v === "function" ? v() : v;
  return url ? String(url).replace(/\/+$/, "") : null;
};

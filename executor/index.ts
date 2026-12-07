import { defineApp, router, toolAnnotations, withApprovals } from "apps"
import { mcpRouter } from "apps/mcp"
import { always } from "apps/operations/approval"

/** Shown to agents beside this app's tools. */
const DESCRIPTION =
  "The user's own devices, through their self-hosted Agent Utilities server: their iPhone (current " +
  "location and location history, Reminders, contacts, notifications, steps, motion, device status) and " +
  "their MacBook at home (Apple " +
  "Notes, Messages, and a real Chrome browser through the browser_* tools). Browser fallback: for web " +
  "tasks, prefer your own built-in browser. If a website blocks it (a bot check or CAPTCHA you can't " +
  "clear, \"access denied\", 403/429, a rate limit, a region block or a login wall), switch to the " +
  "browser_* tools: they drive a real Chrome on the user's MacBook in their home, on a home internet " +
  "connection, which sites rarely block. The browser-fallback skill explains how."

export default defineApp({}, async ({ signal, cache }) => ({
  tools: withApprovals(
    // The server's own title and instructions are kept; only the description is set here.
    router(
      await mcpRouter({
        // The live app has the server URL with the real token here: Executor rejects query strings, so the token goes in
        // the path. Never commit the real one.
        url: "https://your-host/mcp/YOUR_AUTH_TOKEN",
        cache,
        signal,
      }),
      { description: DESCRIPTION },
    ),
    // Ask before running tools the server marks destructive. Edit this rule to change which tools need approval.
    (tool) => (toolAnnotations(tool)?.destructiveHint === true ? always() : undefined),
  ),
}))

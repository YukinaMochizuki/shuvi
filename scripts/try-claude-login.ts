/**
 * By hand: the REAL bundled `claude auth login`, through control/claude-login.ts, on a throwaway login dir. Prints the
 * authorize URL, sends a malformed code to see the binary ask again, then cancels. A real sign-in needs a person.
 *
 *   bun scripts/try-claude-login.ts
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeLogins } from "../src/control/claude-login.ts";

const logins = new ClaudeLogins();
const dir = mkdtempSync(join(tmpdir(), "shuvi-try-login-"));
const v = await logins.start({ name: "try", configDir: dir });
console.log("start:", v.state, v.url ?? v.message);
if (v.state === "waiting_code") {
  const again = await logins.submit("try", "not-a-code");
  console.log("malformed code:", again.state, again.message);
}
logins.cancelAll();
process.exit(0);

/**
 * A stand-in for `claude auth login` (control/claude-login.ts), speaking as the real one does over pipes (CLI 2.1.322):
 * the URL, then "Paste code here if prompted >", then one code per line on stdin.
 *
 *   good-<anything>  the credentials are "written" (CLAUDE_CONFIG_DIR/.fake-login holds the code) and it exits 0
 *   slow-good-<…>    the same, a second later
 *   bad              "Invalid code" and it asks again (CLI 2.1.322's wording)
 *   partial          "That doesn't look like the full code" on the prompt's line, and it asks again (2.1.354's)
 *   refused          "OAuth error: invalid_grant" and it exits 1
 *
 * FAKE_LOGIN_MODE=silent prints nothing and waits (a binary that never gets to its URL); FAKE_LOGIN_MODE=die exits 3
 * once the URL is out. It also records what it saw (argv, BROWSER, CLAUDE_CONFIG_DIR) in CLAUDE_CONFIG_DIR/.fake-env.
 * With FAKE_LOGIN_CREDENTIALS=1 a good code also writes a claude.ai login's `.credentials.json` there, good for 30 days
 * (fake tokens: the code itself as the access token), which the real CLI then runs on (scripts/e2e-login.ts).
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.env.CLAUDE_CONFIG_DIR;
if (dir) writeFileSync(join(dir, ".fake-env"), JSON.stringify({ argv: process.argv.slice(2), browser: process.env.BROWSER ?? null, configDir: dir, botToken: process.env.SHUVI_CONTROL_BOT_TOKEN ?? null }));
const mode = process.env.FAKE_LOGIN_MODE;
if (mode === "silent") {
  // The timer keeps the process alive until it is killed. A top-level await alone does not: from bun 1.5 a process
  // with nothing else pending exits at once (13) with an "unsettled top-level await" warning, as Node does.
  setInterval(() => {}, 1 << 30);
  await new Promise(() => {});
}
process.stdout.write("Opening browser to sign in…\n");
process.stdout.write(
  "If the browser didn't open, visit: https://claude.com/cai/oauth/authorize?code=true&client_id=fake&response_type=code&state=xyz\n\x1b[1mPaste code here if prompted > \x1b[0m",
);
if (mode === "die") process.exit(3);

let buf = "";
for await (const chunk of process.stdin) {
  buf += chunk.toString();
  let i: number;
  while ((i = buf.indexOf("\n")) >= 0) {
    const code = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    // slow-good-<anything>: as good-, after a second (a code still being checked)
    if (code.startsWith("slow-good-")) await new Promise((r) => setTimeout(r, 1000));
    if (code.startsWith("good-") || code.startsWith("slow-good-")) {
      if (dir) writeFileSync(join(dir, ".fake-login"), code);
      if (dir && process.env.FAKE_LOGIN_CREDENTIALS === "1") {
        const later = Date.now() + 30 * 86_400_000;
        const oauth = { accessToken: `sk-ant-oat01-${code}`, refreshToken: "sk-ant-ort01-fake", expiresAt: later, refreshTokenExpiresAt: later, scopes: ["user:inference", "user:profile", "user:sessions:claude_code"], subscriptionType: "max" };
        writeFileSync(join(dir, ".credentials.json"), JSON.stringify({ claudeAiOauth: oauth }));
      }
      process.stdout.write("\nLogin successful.\n");
      process.exit(0);
    }
    if (code === "refused") {
      process.stderr.write("\nOAuth error: invalid_grant\n");
      process.exit(1);
    }
    if (code === "partial") {
      process.stdout.write("That doesn't look like the full code. Copy all of it, including the # in the middle.\nPaste code here if prompted > ");
      continue;
    }
    process.stdout.write("\nInvalid code. Please make sure the full code was copied\nPaste code here if prompted > ");
  }
}

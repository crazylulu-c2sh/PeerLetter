// Loaded with `node --import` before every test file (see the "test" script).
// It keeps the developer's own configuration out of the tests:
// - ~/.claude/peerletter.json can change the wake mode.
// - ~/.codex, ~/.pi and XDG state hold real installs.
// - Running inside Claude Code or Codex leaks session IDs.
// - macOS TMPDIR goes through a /var symlink.
// GitHub CI has none of these, so without this file local runs can disagree with CI.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// macOS TMPDIR is under /var, a symlink to /private/var. Code that resolves paths
// would then disagree with the unresolved paths the tests compare against.
process.env.TMPDIR = fs.realpathSync(os.tmpdir());
const home = fs.mkdtempSync(path.join(os.tmpdir(), "peerletter-test-home-"));
process.on("exit", () => fs.rmSync(home, { recursive: true, force: true }));

for (const name of Object.keys(process.env)) {
  if (name.startsWith("PEERLETTER_") || name.startsWith("CLAUDE_CODE_") || name === "CLAUDECODE" || name === "CODEX_THREAD_ID") delete process.env[name];
}
Object.assign(process.env, {
  HOME: home,
  CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
  CODEX_HOME: path.join(home, ".codex"),
  PI_CODING_AGENT_DIR: path.join(home, ".pi", "agent"),
  XDG_STATE_HOME: path.join(home, ".local", "state"),
});

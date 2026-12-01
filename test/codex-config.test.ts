// #42: Codex rewrites config.toml when it saves /hooks approvals and can drop the
// installer's "# END PeerLetter" comment. Setup must recover an unambiguous block,
// stop with the exact problem otherwise, and uninstall must not leave the block behind.
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { managedTomlBlock, mergeToml } from "../scripts/install.ts";
import { applyGlobal, globalInstallation, uninstallPlan } from "../scripts/global-install.ts";
import { appliedReport, planReport } from "../scripts/setup-report.ts";

const repo = fileURLToPath(new URL("../", import.meta.url));
const stub = (c: { command: string; args: string[] }) => c.args[0] === "--version" ? "2.1.287" : "";
function fixture(t: test.TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "peerletter-codex-config-")), home = path.join(root, "home");
  fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { home, config: path.join(home, ".codex/config.toml") };
}
const block = (command = "/usr/bin/node") => `# BEGIN PeerLetter
[mcp_servers.peerletter]
command = "${command}"
args = ["/checkout/src/stdio.ts","--kind","codex","--wake","codex-queue"]
env_vars = ["PEERLETTER_NAME", "CODEX_THREAD_ID"]
startup_timeout_sec = 10
tool_timeout_sec = 45
`;
const before = `model = "gpt"\n\n`;
// What Codex left behind in the report: the block, a blank line, its own tables, no END line.
const after = `
[hooks.state]

[hooks.state."/home/u/.codex/hooks.json:session_start:0:0"]
trusted_hash = "sha256:abc"

[notice]
hide_full_access_warning = true
`;
const snippet = `# BEGIN PeerLetter\n[mcp_servers.peerletter]\ncommand = "/new/node"\n# END PeerLetter\n`;

test("a block whose end marker Codex dropped is repaired without touching anything else", () => {
  const broken = before + block() + after, repairs: string[] = [];
  const found = managedTomlBlock(broken)!;
  assert.equal(found.repaired, true);
  assert.equal(found.text, block());
  const merged = mergeToml(broken, snippet, repairs, "/home/u/.codex/config.toml");
  assert.equal(merged, before + snippet + after);
  assert.match(repairs[0]!, /^\/home\/u\/\.codex\/config\.toml was missing its "# END PeerLetter" line/);
  // The repaired file has both markers again: a second run is an ordinary replacement.
  const again: string[] = [];
  assert.equal(mergeToml(merged, snippet, again), merged);
  assert.deepEqual(again, []);
  // Blank lines between the comment and its table are still unambiguous.
  assert.equal(mergeToml(block().replace("\n[", "\n\n["), snippet), snippet);
  // A block at the end of the file, without a trailing newline, is recovered too.
  assert.equal(mergeToml(before + block().trimEnd(), snippet), before + snippet);
});

test("ambiguous or contradictory markers stop with the exact problem and the file path", () => {
  const file = "/x/config.toml", end = "# END PeerLetter\n";
  const cases: [string, RegExp][] = [
    [before + `[mcp_servers.peerletter]\ncommand = "n"\n` + end, /\/x\/config\.toml has "# END PeerLetter" but no "# BEGIN PeerLetter"/],
    [block() + end + block() + end, /has 2 "# BEGIN PeerLetter" and 2 "# END PeerLetter" lines/],
    [end + block(), /has "# END PeerLetter" before "# BEGIN PeerLetter"/],
    ["# BEGIN PeerLetter\n[mcp_servers.other]\ncommand = \"n\"\n" + after, /could not be recovered safely/],
    [block() + "enabled = false\n" + after, /It contains "enabled", which the installer does not write/],
  ];
  for (const [text, message] of cases) {
    assert.throws(() => mergeToml(text, snippet, [], file), (error: Error & { code?: string }) => error.code === "INVALID_CONFIG" && message.test(error.message));
  }
  // An intact block keeps the old exact replacement, including a following blank line.
  assert.equal(mergeToml(before + block() + end + after, snippet), before + snippet + after);
});

test("uninstall removes an unchanged block without its end marker, refuses a changed one, and keeps an unmarked table", t => {
  const { home, config } = fixture(t);
  fs.writeFileSync(config, before);
  applyGlobal({ home, client: "codex" }, false, stub);
  const installed = fs.readFileSync(config, "utf8");
  assert.ok(installed.includes("# END PeerLetter"));
  fs.writeFileSync(config, installed.replace("# END PeerLetter\n", "") + after);

  // setup update repairs it and reports that in the preview and the result.
  const plan = globalInstallation({ home, client: "installed" });
  assert.equal(plan.repairs.length, 1);
  // Reports wrap long paths at different places; compare with whitespace folded.
  const flat = (text: string) => text.replace(/\s+/g, " ");
  assert.match(flat(planReport(plan, "installed")), / Repair note \S+config\.toml was missing its "# END PeerLetter" line/);
  assert.match(flat(appliedReport(applyGlobal({ home, client: "installed" }, false, stub), true)), / Repaired note \S+config\.toml was missing/);
  assert.equal(fs.readFileSync(config, "utf8"), installed + after);

  // Uninstall of a block that lost its end marker but kept its keys.
  fs.writeFileSync(config, installed.replace("# END PeerLetter\n", "") + after);
  const removal = uninstallPlan({ home, client: "codex" });
  assert.equal(removal.repairs.length, 1);
  assert.equal(removal.writes.find(w => w.file === config)!.data, before + "\n" + after);

  // A changed key is still refused, with or without the end marker.
  fs.writeFileSync(config, installed.replace("# END PeerLetter\n", "").replace("codex-queue", "none") + after);
  assert.throws(() => uninstallPlan({ home, client: "codex" }), /block changed/);

  // A table with no markers is not provably the installer's: it is kept and reported.
  fs.writeFileSync(config, `[mcp_servers.peerletter]\ncommand = "custom"\n`);
  const kept = uninstallPlan({ home, client: "codex" });
  assert.deepEqual(kept.retained, [config]);
  assert.equal(kept.writes.some(w => w.file === config), false);
});

test("the setup entry point reports an unrecoverable block with its path and exit status 1", t => {
  const { home, config } = fixture(t);
  fs.writeFileSync(config, before);
  applyGlobal({ home, client: "codex" }, false, stub);
  fs.writeFileSync(config, fs.readFileSync(config, "utf8").replace("# BEGIN PeerLetter\n", ""));
  const run = spawnSync(process.execPath, [path.join(repo, "scripts/global-install.ts"), "--client", "codex", "--node", process.execPath, "--preview"],
    { env: { ...process.env, HOME: home, CODEX_HOME: path.join(home, ".codex"), CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
      PI_CODING_AGENT_DIR: path.join(home, ".pi/agent"), XDG_STATE_HOME: path.join(home, ".local/state") }, encoding: "utf8" });
  assert.equal(run.status, 1);
  assert.match(run.stderr, new RegExp(`PeerLetter setup failed: ${config.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} has "# END PeerLetter" but no "# BEGIN PeerLetter"\\. Keep one .+ \\(INVALID_CONFIG\\)`));
});

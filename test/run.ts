// `pnpm test` entry point. It runs the suite with no agent host among its ancestors.
// PeerLetter finds its Claude/Codex/Pi host by walking up the process tree.
// Run inside Claude Code without this launcher, the real Claude process becomes
// every fixture's "host", and watch, hook and session tests fail.
// A middle process starts the runner and exits right away. The OS then
// reparents the runner, which cuts the chain. The runner keeps this terminal's
// stdio and process group, so output and Ctrl-C work as usual. Its exit code
// comes back through fd 3.
import * as fs from "node:fs";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const self = fileURLToPath(import.meta.url);
const [mode, ...files] = process.argv.slice(2);
const tests = files.length ? files : fs.readdirSync(new URL(".", import.meta.url)).filter(f => f.endsWith(".test.ts")).map(f => `test/${f}`);

if (mode === "--detach") {
  spawn(process.execPath, [self, "--run", ...tests], { stdio: ["ignore", "inherit", "inherit", "inherit"] }).unref();
  process.exit(0);
} else if (mode === "--run") {
  const child = spawn(process.execPath, ["--import", "./test/isolate-env.ts", "--test", ...tests], { stdio: ["ignore", "inherit", "inherit"] });
  child.on("exit", (code, signal) => { fs.writeSync(3, String(code ?? (signal ? 1 : 0))); process.exit(0); });
} else {
  const middle = spawn(process.execPath, [self, "--detach", ...(mode ? [mode, ...files] : [])], { stdio: ["ignore", "inherit", "inherit", "pipe"] });
  let result = "";
  middle.stdio[3]!.on("data", chunk => { result += chunk; });
  middle.stdio[3]!.on("end", () => process.exit(result ? Number(result) : 1));
}

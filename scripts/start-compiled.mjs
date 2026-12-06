import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const rawTarget = process.argv[2];
if (!rawTarget) {
  console.error("Usage: node scripts/start-compiled.mjs <binary-path>");
  process.exit(1);
}

const isWin = process.platform === "win32";
const resolvedBase = path.resolve(process.cwd(), rawTarget);
const candidates = isWin && !resolvedBase.toLowerCase().endsWith(".exe")
  ? [`${resolvedBase}.exe`, resolvedBase]
  : [resolvedBase];

const binaryPath = candidates.find((p) => fs.existsSync(p));
if (!binaryPath) {
  console.error(
    `[start-compiled] Compiled binary not found. Checked: ${candidates.join(", ")}`
  );
  process.exit(1);
}

const child = spawn(binaryPath, [], {
  cwd: process.cwd(),
  env: {
    ...process.env,
    NODE_ENV: "production",
  },
  stdio: "inherit",
});

let shuttingDown = false;
const stopChild = (signal = "SIGTERM") => {
  if (shuttingDown || child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  shuttingDown = true;
  try {
    if (isWin && child.pid) {
      spawnSync("taskkill", ["/pid", String(child.pid), "/f", "/t"], {
        stdio: "ignore",
      });
    } else {
      child.kill(signal);
    }
  } catch {}
};

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    stopChild(sig);
  });
}
process.on("exit", () => {
  stopChild("SIGTERM");
});

child.on("error", (err) => {
  console.error(`[start-compiled] Failed to launch ${binaryPath}:`, err);
  process.exit(1);
});

child.on("exit", (code, signal) => {
  if (signal) {
    process.exit(128);
  }
  process.exit(code ?? 0);
});

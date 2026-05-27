/**
 * scheduler.js
 *
 * Auto-crawl scheduler: runs the full pipeline (get-posts → get-comments)
 * then waits 6 hours before repeating. The 6-hour interval is counted from
 * the moment the previous cycle finishes, so runs never overlap.
 *
 * Usage:
 *   npm run crawl:auto
 *   node scripts/scheduler.js
 *   CRAWL_INTERVAL_HOURS=3 node scripts/scheduler.js   # override interval
 */

const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const LOCK_FILE = path.join(ROOT, ".crawl.lock");
const INTERVAL_HOURS = Number(process.env.CRAWL_INTERVAL_HOURS || 6);
const INTERVAL_MS = INTERVAL_HOURS * 60 * 60 * 1000;

function log(msg) {
  const ts = new Date().toISOString();
  process.stdout.write(`[${ts}] ${msg}\n`);
}

function runScript(scriptPath) {
  return new Promise((resolve, reject) => {
    log(`Starting: node ${path.relative(ROOT, scriptPath)}`);

    const proc = spawn("node", [scriptPath], {
      cwd: ROOT,
      stdio: "inherit",
      env: { ...process.env },
    });

    proc.on("error", (err) => {
      log(`Failed to start process: ${err.message}`);
      reject(err);
    });

    proc.on("close", (code) => {
      if (code === 0) {
        log(`Finished: node ${path.relative(ROOT, scriptPath)}`);
        resolve();
      } else {
        const err = new Error(`Process exited with code ${code}`);
        log(`Error: ${err.message}`);
        reject(err);
      }
    });
  });
}

function writeLock(cycleNumber) {
  const payload = {
    pid: process.pid,
    cycleNumber,
    startedAt: new Date().toISOString(),
  };
  fs.writeFileSync(LOCK_FILE, JSON.stringify(payload, null, 2), "utf8");
}

function releaseLock() {
  try {
    if (fs.existsSync(LOCK_FILE)) fs.unlinkSync(LOCK_FILE);
  } catch {}
}

function checkStaleLock() {
  if (!fs.existsSync(LOCK_FILE)) return;

  try {
    const raw = fs.readFileSync(LOCK_FILE, "utf8");
    const lock = JSON.parse(raw);
    const pid = lock?.pid;

    // Check if the PID is still alive
    if (pid && pid !== process.pid) {
      try {
        process.kill(pid, 0); // Signal 0 = check existence only
        log(`Warning: another scheduler is already running (PID ${pid}). Exiting.`);
        process.exit(1);
      } catch {
        // Process doesn't exist — stale lock, clean it up
        log(`Removing stale lock file from PID ${pid}`);
        releaseLock();
      }
    }
  } catch {
    releaseLock();
  }
}

async function runCrawlCycle(cycleNumber) {
  log(`===== Crawl cycle #${cycleNumber} started =====`);
  writeLock(cycleNumber);

  let success = true;

  try {
    // Phase 1: discover posts
    log("Phase 1/2 — Scanning group posts...");
    await runScript(path.join(ROOT, "scripts/features/get-post-info/index.js"));
  } catch (err) {
    log(`Phase 1 failed: ${err.message}. Continuing to phase 2 anyway.`);
    success = false;
  }

  try {
    // Phase 2: collect comments for newly discovered posts
    log("Phase 2/2 — Collecting comments...");
    await runScript(path.join(ROOT, "scripts/get_all_comments.js"));
  } catch (err) {
    log(`Phase 2 failed: ${err.message}`);
    success = false;
  }

  releaseLock();
  log(
    `===== Crawl cycle #${cycleNumber} finished (${success ? "success" : "with errors"}) =====`,
  );
  return success;
}

async function main() {
  checkStaleLock();

  log(`Auto-crawl scheduler started.`);
  log(`Interval: ${INTERVAL_HOURS} hours between cycles.`);
  log(`PID: ${process.pid}`);

  // Graceful shutdown
  let shuttingDown = false;
  let shutdownTimer = null;

  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`Received ${signal}. Scheduler will stop after current cycle finishes.`);
    if (shutdownTimer) clearTimeout(shutdownTimer);
    releaseLock();
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  let cycleNumber = 0;

  const scheduleNext = () => {
    if (shuttingDown) {
      log("Scheduler stopped.");
      process.exit(0);
    }

    const nextAt = new Date(Date.now() + INTERVAL_MS);
    log(`Next crawl scheduled at: ${nextAt.toISOString()} (in ${INTERVAL_HOURS}h)`);

    shutdownTimer = setTimeout(async () => {
      cycleNumber += 1;
      await runCrawlCycle(cycleNumber);
      scheduleNext();
    }, INTERVAL_MS);
  };

  // Run the first cycle immediately
  cycleNumber += 1;
  await runCrawlCycle(cycleNumber);
  scheduleNext();
}

main().catch((err) => {
  log(`Fatal error: ${err.message}`);
  releaseLock();
  process.exit(1);
});

/**
 * index.js
 *
 * Main entry point for the get-post-info feature.
 * Launches a Chromium browser with saved login state, distributes group URLs
 * among worker tabs, and runs the full scan pipeline for each group.
 */

const { chromium } = require("playwright");
const fs = require("fs");

const { groupUrls } = require("../../config/groups");
const { GROUP_CONCURRENCY } = require("./constants");
const { setupFastPage } = require("../../lib/browser-helpers");
const { scanGroup } = require("./scan-group");

function getTargetGroupUrls() {
  const rawFilter = String(
    process.env.GROUP_ONLY || process.env.GROUP_FILTER || "",
  ).trim();
  if (!rawFilter) return groupUrls;

  const filters = rawFilter
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);

  return groupUrls.filter((url) => {
    const normalizedUrl = url.toLowerCase();
    return filters.some((filter) => normalizedUrl.includes(filter));
  });
}

// ─── MAIN ENTRY POINT ───────────────────────────────────────────────────────
// Self-invoking async function that orchestrates the entire scraping pipeline.
(async () => {
  // Launch a visible (non-headless) browser so FB doesn't flag it as a bot
  const browser = await chromium.launch({
    headless: false,
  });

  try {
    // Ensure the top-level "data" directory exists
    if (!fs.existsSync("data")) fs.mkdirSync("data");

    const targetGroupUrls = getTargetGroupUrls();
    if (!targetGroupUrls.length) {
      throw new Error("No groups matched GROUP_ONLY/GROUP_FILTER");
    }

    // Determine how many group-scanning workers to run in parallel
    const workerCount = Math.min(
      GROUP_CONCURRENCY,
      Math.max(1, targetGroupUrls.length),
    );
    let cursor = 0; // Shared index for distributing groups among workers

    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        // Create a browser context with saved login cookies and a realistic user agent
        const context = await browser.newContext({
          storageState: "storageState.json", // Pre-saved Facebook login session
          userAgent:
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
          viewport: { width: 1440, height: 900 },
        });

        // Create in this context a page with fast mode (blocks images/fonts)
        const page = await context.newPage();
        await setupFastPage(page);

        try {
          // Process each group URL sequentially within this worker
          while (cursor < targetGroupUrls.length) {
            const currentIndex = cursor++;
            await scanGroup(context, page, targetGroupUrls[currentIndex]);
            await page.waitForTimeout(1500); // Brief pause between groups
          }
        } finally {
          await context.close(); // Clean up browser context
        }
      }),
    );
  } catch (error) {
    console.error("Error:", error.message);
  } finally {
    await browser.close(); // Always close the browser on exit
  }
})();

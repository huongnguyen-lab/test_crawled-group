/**
 * browser-helpers.js
 *
 * Playwright browser utility functions:
 * - Page setup (blocking images/fonts for speed)
 * - Feed statistics collection
 * - Scroll-and-wait logic for infinite scroll feeds
 * - Feed sort order switching ("New posts")
 */

/**
 * Block image, media, and font requests to speed up page loads.
 * We only need the HTML/JS content for scraping, not visual assets.
 */
async function setupFastPage(page) {
  await page.route("**/*", (route) => {
    // Abort requests for heavy resources we don't need
    if (["image", "media", "font"].includes(route.request().resourceType())) {
      return route.abort();
    }
    // Let all other requests (HTML, JS, CSS, XHR) pass through
    route.continue();
  });
}

/**
 * Collect current feed metrics from the browser:
 * - articleCount: how many post articles are in the DOM
 * - scrollHeight: total scrollable height of the page
 * - viewportHeight: visible window height
 * Used to detect when new content has loaded after scrolling.
 */
async function getFeedStats(page) {
  return await page.evaluate(() => ({
    articleCount: document.querySelectorAll('div[role="article"]').length,
    scrollHeight: Math.max(
      document.body?.scrollHeight || 0,
      document.documentElement?.scrollHeight || 0,
    ),
    viewportHeight: window.innerHeight || 0,
  }));
}

/**
 * After scrolling, poll the feed stats until either:
 *   - New articles appear or the scroll height grows (content loaded)
 *   - No change detected for 3 consecutive polls (feed is stale)
 *   - The timeout expires
 *
 * @param {Page} page           - Playwright page
 * @param {Object} beforeStats  - Feed stats snapshot taken before scrolling
 * @param {number} timeoutMs    - Max time to wait (default 2400ms)
 * @returns {Object} The latest feed stats snapshot
 */
async function waitForFeedAdvance(page, beforeStats, timeoutMs = 2400) {
  const deadline = Date.now() + timeoutMs;
  let latestStats = beforeStats;
  let stablePolls = 0; // Count of consecutive polls with no growth

  while (Date.now() < deadline) {
    await page.waitForTimeout(250); // Poll every 250ms
    latestStats = await getFeedStats(page);

    const articleIncreased =
      latestStats.articleCount > beforeStats.articleCount;
    const heightIncreased = latestStats.scrollHeight > beforeStats.scrollHeight;

    if (articleIncreased || heightIncreased) {
      stablePolls = 0; // Content is still loading — reset stability counter
      continue;
    }

    stablePolls += 1;
    if (stablePolls >= 3) {
      break; // No new content for 3 polls (~750ms) — assume load is done
    }
  }

  return latestStats;
}

/**
 * Ensure the group feed is sorted by "New posts" (newest first).
 * If the current sort label is already "New posts" / "Bài viết mới", do nothing.
 * Otherwise, click the sort dropdown and select the "New posts" option.
 * Returns true if the sort was confirmed, false if it couldn't be verified.
 */
async function setGroupToNewPostsStrict(page) {
  // The label we want to end up with (English + Vietnamese)
  const targetTexts = ["New posts", "Bài viết mới"];
  // All possible sort labels — any of these could be the current dropdown text
  const openerTexts = [
    "Most relevant",
    "Phù hợp nhất",
    "Recent activity",
    "Hoạt động gần đây",
    "New posts",
    "Bài viết mới",
  ];

  // Read the currently displayed sort label from the page DOM
  async function readCurrentSortLabel() {
    return await page.evaluate((texts) => {
      const loweredTargets = texts.map((text) => text.toLowerCase());
      const nodes = Array.from(
        document.querySelectorAll('div[role="button"], span, div'),
      );

      const isVisible = (node) => {
        const rect = node.getBoundingClientRect();
        const style = window.getComputedStyle(node);
        return (
          rect.width > 0 &&
          rect.height > 0 &&
          style.display !== "none" &&
          style.visibility !== "hidden"
        );
      };

      const hit = nodes.find((node) => {
        const text = (node.innerText || node.textContent || "")
          .replace(/\s+/g, " ")
          .trim();
        if (!text || !isVisible(node)) return false;

        const lowered = text.toLowerCase();
        return loweredTargets.some(
          (target) => lowered === target || lowered.includes(target),
        );
      });

      return hit
        ? (hit.innerText || hit.textContent || "").replace(/\s+/g, " ").trim()
        : "";
    }, openerTexts);
  }

  /**
   * Try to click a visible element matching one of the given texts and selectors.
   * First tries Playwright locators, then falls back to raw DOM click via page.evaluate.
   * Returns a description string of what was clicked, or empty string on failure.
   */
  async function clickText(texts, selectors) {
    // Attempt 1: use Playwright locators (more reliable click simulation)
    for (const selector of selectors) {
      for (const text of texts) {
        const locator = page.locator(`${selector}:has-text("${text}")`).first();
        const visible = await locator.isVisible().catch(() => false);
        if (!visible) continue;

        try {
          await locator.click({ force: true });
          return `${selector}:${text}`;
        } catch {}
      }
    }

    // Attempt 2: fall back to clicking via in-browser JavaScript (for elements Playwright can't reach)
    return await page.evaluate((candidateTexts) => {
      const loweredTargets = candidateTexts.map((text) => text.toLowerCase());
      const nodes = Array.from(
        document.querySelectorAll(
          'div[role="button"], div[role="menuitem"], div[role="option"], span, div',
        ),
      );

      const isVisible = (node) => {
        const rect = node.getBoundingClientRect();
        const style = window.getComputedStyle(node);
        return (
          rect.width > 0 &&
          rect.height > 0 &&
          style.display !== "none" &&
          style.visibility !== "hidden"
        );
      };

      const hit = nodes.find((node) => {
        const text = (node.innerText || node.textContent || "")
          .replace(/\s+/g, " ")
          .trim();
        if (!text || !isVisible(node)) return false;

        const lowered = text.toLowerCase();
        return loweredTargets.some(
          (target) => lowered === target || lowered.includes(target),
        );
      });

      if (!hit) return "";
      hit.click();
      return (hit.innerText || hit.textContent || "")
        .replace(/\s+/g, " ")
        .trim();
    }, texts);
  }

  // Step 1: Check if we're already on "New posts" — no action needed
  const initialLabel = await readCurrentSortLabel();
  if (
    initialLabel.toLowerCase().includes("new posts") ||
    initialLabel.toLowerCase().includes("bài viết mới")
  ) {
    console.log(`   confirmed feed sort = ${initialLabel}`);
    return true;
  }

  // Step 2: Click the sort dropdown opener (could say "Most relevant", "Recent activity", etc.)
  const opener = await clickText(openerTexts, ['div[role="button"]', "span"]);
  if (!opener) {
    console.log("   sort control not found, cannot verify New posts");
    return false;
  }

  // Wait for the dropdown menu to appear
  await page.waitForTimeout(1200);

  // Step 3: Click "New posts" / "Bài viết mới" inside the dropdown
  const option = await clickText(targetTexts, [
    'div[role="menuitem"]',
    'div[role="option"]',
    'div[role="button"]',
    "span",
  ]);

  // Wait for the feed to re-sort
  await page.waitForTimeout(2500);

  // Step 4: Verify the sort label actually changed
  const finalLabel = await readCurrentSortLabel();
  const confirmed =
    finalLabel.toLowerCase().includes("new posts") ||
    finalLabel.toLowerCase().includes("bài viết mới");

  if (confirmed) {
    console.log(`   confirmed feed sort = ${finalLabel}`);
    return true;
  }

  // Sort change failed — log diagnostic info
  console.log(
    `   could not confirm New posts | opener=${opener || "-"} | option=${option || "-"} | final=${finalLabel || "-"}`,
  );
  return false;
}

module.exports = {
  setupFastPage,
  getFeedStats,
  waitForFeedAdvance,
  setGroupToNewPostsStrict,
};

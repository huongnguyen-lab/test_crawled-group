/**
 * feed-scanner.js
 *
 * Handles the "discovery" phase of post scraping:
 * - Extracts visible post candidates from the feed DOM
 * - Scrolls through the feed collecting new candidates
 * - Stops when the candidate limit is reached or the feed is exhausted
 */

const { extractGroupName } = require("../../config/groups");
const {
  normalizeUrl,
  normalizePostTitle,
  buildChronologicalGroupUrl,
  extractPostIdFromUrl,
} = require("../../lib/url-utils");
const {
  CANDIDATE_POST_LIMIT,
  MAX_SCROLL_ROUNDS,
  FEED_STABLE_ROUNDS,
  OLD_POST_STOP_STREAK,
} = require("./constants");
const {
  getFeedStats,
  waitForFeedAdvance,
  setGroupToNewPostsStrict,
} = require("../../lib/browser-helpers");
const { parsePostDate } = require("../../lib/should_crawl");

// Text strings that indicate UI noise (never part of a post's actual content)
const TITLE_NOISE_EXACT = new Set([
  "like",
  "comment",
  "share",
  "send",
  "reels",
  "thích",
  "bình luận",
  "chia sẻ",
  "gửi",
  "facebook",
]);

// Patterns for non-content lines (timestamps, sort labels, placeholder text)
const TITLE_NOISE_PATTERNS = [
  /^\d+$/, // pure numbers (reaction/comment counts)
  /^\d+\s*(phút|giờ|ngày|tuần|tháng|năm|m|h|d|w)$/i, // relative timestamps
  /^(most relevant|new posts|recent activity|bài viết mới)$/i,
  /^(write a comment|bình luận với tư cách)/i,
];

/**
 * Extract the first meaningful line from an article's raw innerText.
 * Skips UI labels (Like, Share…), timestamps, and other noise.
 */
function extractTitleFromRawText(rawText) {
  return (
    rawText
      .split("\n")
      .map((line) => line.replace(/\s+/g, " ").trim())
      .find((line) => {
        if (!line || line.length < 5) return false;
        if (TITLE_NOISE_EXACT.has(line.toLowerCase())) return false;
        if (TITLE_NOISE_PATTERNS.some((p) => p.test(line))) return false;
        return true;
      }) || ""
  );
}

function getRecent30DayWindow() {
  const now = new Date();
  const startOfToday = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
    0,
    0,
    0,
    0,
  );
  const startOfWindow = new Date(startOfToday);
  startOfWindow.setDate(startOfWindow.getDate() - 29);

  return {
    startMs: startOfWindow.getTime(),
  };
}

function isWithinRecent30DaysInclusive(dateValue, window = getRecent30DayWindow()) {
  const parsed = parsePostDate(dateValue);
  if (!parsed) return false;
  return parsed.getTime() >= window.startMs;
}

function extractDateHintFromRawText(rawText) {
  const lines = String(rawText || "")
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean);

  for (const line of lines.slice(0, 8)) {
    if (TITLE_NOISE_EXACT.has(line.toLowerCase())) continue;

    const parsed = parsePostDate(line);
    if (parsed) {
      return {
        raw: line,
        iso: parsed.toISOString(),
      };
    }
  }

  return { raw: "", iso: "" };
}

async function readLocatorText(locator, timeout = 1000) {
  if (!(await locator.count().catch(() => 0))) return "";
  return locator.innerText({ timeout }).catch(() => "");
}

/**
 * Extract post candidates from the currently visible feed using Playwright locators:
 *   1. Locate div[role="feed"] as the feed container
 *   2. Iterate each article inside it one by one
 *   3. Read visible text via locator.innerText() for the post title
 *   4. Click the post's comment link to open the post detail popup,
 *      then read page.url() to capture the post ID from the URL
 *
 * @param {Page} page        - Playwright page handle (the group feed tab)
 * @param {string} groupName - Used to build canonical post URLs
 * @returns {Array<{postId, url, postTitle}>} Array of discovered post stubs
 */
async function extractVisiblePostCandidates(page, groupName) {
  console.log("Start extracting visible post candidates from the feed DOM...");
  const results = [];
  const seen = new Set();

  // Step 1: Locate the feed container (single root div for the group feed)
  console.log("Locating feed container with div[role='feed']...");
  const feed = page.locator('div[role="feed"]').first();
  if (!(await feed.count())) return [];

  // Step 2: Snapshot all article elements currently rendered inside the feed
  console.log("Extracting article elements inside the feed...");
  const articles = await feed.locator(":scope > *").all();

  for (let i = 1; i < articles.length; i++) {
    try {
      console.log(`Processing article ${i + 1} of ${articles.length}...`);
      const article = articles[i];
      if (!(await article.isVisible().catch(() => false))) {
        console.log(`   skip: article ${i + 1} is not visible`);
        continue;
      }

      // Step 3: Read all visible text in one call — fast and avoids complex DOM traversal
      const articleContent = article.locator('div[dir="auto"].html-div').first();
      let rawText = await readLocatorText(articleContent, 1000);
      if (!rawText) {
        rawText = await article.innerText({ timeout: 1000 }).catch(() => "");
      }
      const postTitle = normalizePostTitle(extractTitleFromRawText(rawText));
      const dateHint = extractDateHintFromRawText(rawText);
      console.log(`   extracted post title: "${postTitle}"`);
      if (!postTitle) continue; // Skip articles with no meaningful title

      // Step 4: Click the first post-level link (comment area) that carries the post ID
      // in its href. Clicking it opens the post detail popup and updates page.url().
      // Exclude comment/reply deep-links so we land on the root post URL.
      const commentLink = article
        .locator(
          'div[aria-label="Viết bình luận"], div[aria-label="Leave a comment"]',
        )
        .first();

      if (!(await commentLink.count())) {
        console.log(
          `   warning: no comment link found for article ${i + 1}, skipping post URL extraction`,
        );
        continue;
      }

      const urlBefore = page.url();

      await commentLink.scrollIntoViewIfNeeded().catch((error) => {
        console.log(
          `   warning: failed to scroll comment link into view: ${error.message}`,
        );
      });
      await commentLink.click({ force: true, timeout: 3000 }).catch((error) => {
        console.log(
          `   warning: failed to click comment link: ${error.message}`,
        );
      });

      // Wait up to 3 s for the address bar to change to the post permalink
      await page
        .waitForFunction((prev) => location.href !== prev, urlBefore, {
          timeout: 3000,
        })
        .catch((error) => {
          console.log(
            `   warning: URL did not change after clicking comment link: ${error.message}`,
          );
        });

      const postUrl = page.url();
      const postId = extractPostIdFromUrl(postUrl);

      if (postId && !seen.has(postId)) {
        seen.add(postId);
        results.push({
          postId,
          url: `https://www.facebook.com/groups/${groupName}/posts/${postId}`,
          postTitle,
          postContent: rawText,
          feedDateHint: dateHint.iso,
          rawFeedDateHint: dateHint.raw,
        });
      }
    } catch (error) {
      console.log(
        `   warning: failed to extract post URL for article ${i + 1}: ${error.message}`,
      );
    } finally {
      // Close the popup (Escape works for FB dialog overlays)
      await page.keyboard.press("Escape").catch((error) => {
        console.log(
          `   warning: failed to press Escape to close popup: ${error.message}`,
        );
      });
      await page.waitForTimeout(500);

      // If clicking navigated fully away from the group feed, go back
      const afterUrl = page.url();
      if (afterUrl.includes("/posts/") || afterUrl.includes("/permalink/")) {
        await page.goBack({ waitUntil: "domcontentloaded" }).catch((error) => {
          console.log(
            `   warning: failed to go back to group feed: ${error.message}`,
          );
        });
        await page.waitForTimeout(1000);
      }
    }
  }

  return results;
}

/**
 * Navigate to a group feed, scroll through it, and collect candidate post stubs.
 * This is the "discovery" phase — it finds posts but does NOT verify their dates yet.
 *
 * @param {Page} page                    - Playwright page (already logged in)
 * @param {string} groupUrl              - Full URL of the Facebook group
 * @param {Map} archivedRecentPosts      - Previously known posts (for reference, not mutated)
 * @returns {Array<Object>} Array of candidate posts with { postId, url, postTitle, feedOrder }
 */
async function collectCandidatePosts(
  page,
  groupUrl,
  archivedRecentPosts,
  candidatePostLimit = CANDIDATE_POST_LIMIT,
) {
  const groupName = extractGroupName(groupUrl) || "unknown_group";
  console.log(`\nScanning candidate posts from: ${groupUrl}`);

  // Navigate to the group feed with chronological sorting parameter
  const chronologicalUrl = buildChronologicalGroupUrl(groupUrl);
  await page.goto(chronologicalUrl, {
    waitUntil: "domcontentloaded",
    timeout: 60000,
  });
  await page.waitForTimeout(5000); // Wait for FB's JS to render the feed

  // Pre-scroll: scroll down for 1 minute to load more posts into the feed
  console.log("Pre-scrolling feed for 60 seconds to load more posts...");
  const preScrollEnd = Date.now() + 1000 * candidatePostLimit;
  while (Date.now() < preScrollEnd) {
    await page.evaluate(() => window.scrollBy(0, 1800));
    await page.waitForTimeout(2000);
  }
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForTimeout(1000); // Wait for the page to settle at the top

  // Try to ensure the feed is sorted by "New posts" (FB may ignore the URL param)
  const sortConfirmed = await setGroupToNewPostsStrict(page);
  if (!sortConfirmed) {
    console.log("   warning: feed sort is not confirmed as New posts");
  } else {
    console.log("   feed sort confirmed as New posts");
  }

  const candidates = new Map(); // postId -> candidate entry

  let stableRounds = 0; // Consecutive scrolls with no new candidates found
  let noGrowthRounds = 0; // Consecutive scrolls where the DOM didn't grow
  let oldPostStreak = 0; // Consecutive newly discovered posts whose feed hint is older than 30 days
  let sawRecentWindowPost = false;
  const recentWindow = getRecent30DayWindow();

  // Main scroll loop — keep scrolling until we have enough candidates or the feed is exhausted
  for (let scrollCount = 0; scrollCount < MAX_SCROLL_ROUNDS; scrollCount++) {
    const beforeStats = await getFeedStats(page);
    // Extract all post stubs currently visible in the DOM
    const visiblePosts = await extractVisiblePostCandidates(page, groupName);

    // Add any newly discovered posts to our candidates map
    let newCandidates = 0;
    for (const entry of visiblePosts) {
      const postId = String(entry?.postId || "").trim();
      if (!postId) continue; // Skip entries with no post ID
      if (candidates.has(postId)) continue; // Already collected this one

      candidates.set(postId, {
        postId,
        url:
          normalizeUrl(entry.url) ||
          `https://www.facebook.com/groups/${groupName}/posts/${postId}`,
        postTitle: normalizePostTitle(entry.postTitle),
        postContent: entry.postContent,
        feedDateHint: entry.feedDateHint || "",
        rawFeedDateHint: entry.rawFeedDateHint || "",
        feedOrder: candidates.size + 1, // Track the order posts appeared in the feed
      });
      newCandidates += 1;

      if (entry.feedDateHint) {
        if (isWithinRecent30DaysInclusive(entry.feedDateHint, recentWindow)) {
          sawRecentWindowPost = true;
          oldPostStreak = 0;
        } else if (sawRecentWindowPost) {
          oldPostStreak += 1;
        }
      }

      if (candidates.size >= candidatePostLimit) {
        break; // We have enough candidates
      }
    }

    // Log progress for each scroll iteration
    console.log(
      `   scroll ${scrollCount + 1}: visible=${visiblePosts.length}, candidates_total=${candidates.size}, new_candidates=${newCandidates}, articles=${beforeStats.articleCount}`,
    );

    if (candidates.size >= candidatePostLimit) {
      console.log(`   stop: reached candidate limit ${candidatePostLimit}`);
      break;
    }

    if (sawRecentWindowPost && oldPostStreak >= OLD_POST_STOP_STREAK) {
      console.log(
        `   stop: crossed recent 30-day window with ${oldPostStreak} consecutive older feed posts`,
      );
      break;
    }

    // Track how many scrolls in a row found no new candidates
    stableRounds = newCandidates === 0 ? stableRounds + 1 : 0;

    // Scroll down aggressively (2.5x viewport height or at least 1800px)
    await page.evaluate((viewportHeight) => {
      window.scrollBy(0, Math.max(viewportHeight * 2.5, 1800));
    }, beforeStats.viewportHeight || 900);

    // Wait for Facebook to load more content after scrolling
    const afterStats = await waitForFeedAdvance(page, beforeStats, 2400);
    // Check if the DOM actually grew (new articles or taller page)
    const domGrew =
      afterStats.articleCount > beforeStats.articleCount ||
      afterStats.scrollHeight > beforeStats.scrollHeight;

    noGrowthRounds = domGrew ? 0 : noGrowthRounds + 1;

    // Stop if no new candidates for FEED_STABLE_ROUNDS scrolls AND the DOM hasn't grown for 12 scrolls
    if (stableRounds >= FEED_STABLE_ROUNDS && noGrowthRounds >= 12) {
      console.log("   stop: feed candidate discovery stabilized");
      break;
    }
  }

  // Convert the candidates map to an array and return
  return [...candidates.values()];
}

module.exports = {
  extractVisiblePostCandidates,
  collectCandidatePosts,
};

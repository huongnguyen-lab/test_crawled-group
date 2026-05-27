/**
 * post-verifier.js
 *
 * Handles the "verification" phase of post scraping:
 * - Opens each candidate post in its own browser tab
 * - Extracts the publish date using 3 strategies (scripts, DOM, tooltip hover)
 * - Extracts the full post title from the individual post page
 * - Categorizes posts (within 30 days, archived fallback, or unverified)
 */

const { THIRTY_DAYS_MS, parsePostDate } = require("../../lib/should_crawl");
const { parseAbsoluteDateToISO } = require("../../lib/date_utils");
const { isWithin30Days } = require("../../lib/date-helpers");
const { VERIFY_CONCURRENCY } = require("./constants");
const { normalizePostTitle } = require("../../lib/url-utils");
const {
  isReasonablePostDate,
  isAmbiguousDateText,
} = require("../../lib/date-helpers");
const { setupFastPage } = require("../../lib/browser-helpers");

/**
 * Extract the publish date of a specific post from its individual page.
 * Uses three strategies in order of reliability:
 *   1. Parse Unix timestamps from inline <script> tags (most accurate)
 *   2. Read <time> elements or aria-label/title attributes on post links
 *   3. Hover over the date link to trigger a tooltip with the full date
 *
 * @param {Page} page       - Playwright page (already navigated to the post URL)
 * @param {string} groupName - Group slug for building CSS selectors
 * @param {string} postId   - Numeric post ID to target the right link
 * @returns {string} ISO-8601 date string, or "" if date could not be extracted
 */
async function getPostDate(page, groupName, postId) {
  // CSS selector matching <a> links that point to this specific post (excluding comment links)
  const exactSelector = [
    `a[href*="/groups/${groupName}/posts/${postId}"]:not([href*="comment_id="]):not([href*="reply_comment_id="])`,
    `a[href*="/posts/${postId}"]:not([href*="comment_id="]):not([href*="reply_comment_id="])`,
    `a[href*="/permalink/${postId}"]:not([href*="comment_id="]):not([href*="reply_comment_id="])`,
    `a[href*="story_fbid=${postId}"]:not([href*="comment_id="]):not([href*="reply_comment_id="])`,
    `a[href*="${postId}"]:not([href*="comment_id="]):not([href*="reply_comment_id="])`,
  ].join(", ");

  // Strategy 1: Extract Unix timestamp from inline <script> JSON data (most reliable)
  const dateFromScripts = await page.evaluate((currentPostId) => {
    const scripts = Array.from(document.scripts || []);
    const candidates = [];

    for (const script of scripts) {
      const txt = script.textContent || "";
      // Only inspect scripts that mention this post's ID
      if (!txt || !txt.includes(currentPostId)) continue;

      // Look for common FB timestamp field names (all are 10-digit Unix seconds)
      const regexes = [
        /"creation_time":(\d{10})/g,
        /"publish_time":(\d{10})/g,
        /"story_creation_time":(\d{10})/g,
        /"timestamp":(\d{10})/g,
      ];

      for (const regex of regexes) {
        let match;
        while ((match = regex.exec(txt)) !== null) {
          candidates.push(Number(match[1]));
        }
      }
    }

    // Pick the first reasonable Unix timestamp (between ~2001 and ~2286)
    const ts = candidates.find(
      (value) => value > 1000000000 && value < 9999999999,
    );
    return ts ? new Date(ts * 1000).toISOString() : "";
  }, postId);

  // If we got a date from scripts and it passes the sanity check, use it
  if (dateFromScripts && isReasonablePostDate(dateFromScripts))
    return dateFromScripts;

  // Strategy 2: Look for <time> elements or aria-label/title attributes on post links
  const directDate = await page.evaluate(
    ({ exactSelector }) => {
      // If the post opened in a dialog overlay, scope the search to that dialog
      const root =
        document.querySelector('div[role="dialog"]:not([aria-label])') ||
        document;
      const anchors = Array.from(root.querySelectorAll(exactSelector));

      for (const anchor of anchors) {
        // Check for a <time> element (either the anchor itself or a child)
        const timeEl = anchor.matches("time")
          ? anchor
          : anchor.querySelector("time");
        if (timeEl) {
          // <time datetime="2026-04-05T12:00:00Z"> is the most reliable
          const datetime = (timeEl.getAttribute("datetime") || "").trim();
          if (datetime) return { source: "time-datetime", value: datetime };

          // Fall back to the text content of the <time> element
          const timeText = (timeEl.textContent || "").trim();
          if (timeText) return { source: "time-text", value: timeText };
        }

        // Check accessibility attributes which sometimes contain the full date
        const aria = (anchor.getAttribute("aria-label") || "").trim();
        if (aria) return { source: "aria-label", value: aria };

        const title = (anchor.getAttribute("title") || "").trim();
        if (title) return { source: "title", value: title };

        // Last resort: the visible link text (e.g. "April 5 at 2:30 PM")
        const text = (anchor.innerText || "").trim();
        if (text) return { source: "anchor-text", value: text };
      }

      return null;
    },
    { exactSelector },
  );

  // If we found a datetime attribute, try to parse it
  if (directDate?.source === "time-datetime") {
    const parsedDirectDate = parseAbsoluteDateToISO(directDate.value);
    if (parsedDirectDate && isReasonablePostDate(parsedDirectDate))
      return parsedDirectDate;
  }

  // For other sources, only parse if the text isn't ambiguous (has a full year, etc.)
  if (directDate?.value && !isAmbiguousDateText(directDate.value)) {
    const parsedDirectDate = parseAbsoluteDateToISO(directDate.value);
    if (parsedDirectDate && isReasonablePostDate(parsedDirectDate))
      return parsedDirectDate;
  }

  // Strategy 3: Hover over the date link to trigger a tooltip with the full date
  // FB often shows a tooltip like "Sunday, April 5, 2026 at 2:30 PM" on hover
  const candidate = page.locator(exactSelector).first();
  if (await candidate.count()) {
    try {
      await candidate.scrollIntoViewIfNeeded().catch(() => {});
      await page.waitForTimeout(300);
      // Hover to trigger the tooltip
      await candidate.hover();
      await page.waitForTimeout(1200); // Wait for tooltip animation

      // Read the tooltip text
      const tooltip = page.locator('[role="tooltip"]').last();
      const tooltipText = (await tooltip.innerText().catch(() => "")).trim();
      if (!isAmbiguousDateText(tooltipText)) {
        const parsedTooltip = parseAbsoluteDateToISO(tooltipText);
        if (parsedTooltip && isReasonablePostDate(parsedTooltip))
          return parsedTooltip;
      }
    } catch {}
  }

  // All strategies failed — return empty string
  return "";
}

/**
 * Extract the post's text content ("title") from the individual post page.
 * Looks only at the FIRST article element (the post body), ignoring comments.
 * Filters out UI noise (buttons, labels, CTA text) to get clean post text.
 *
 * @param {Page} page            - Playwright page (navigated to a post URL)
 * @param {string} fallbackTitle - Title from the feed scan to use if extraction fails
 * @returns {string} Cleaned post title text
 */
async function getPostTitle(page, fallbackTitle = "") {
  const extracted = await page.evaluate(() => {
    // Scope to dialog overlay if present, otherwise use the full document
    const root =
      document.querySelector('div[role="dialog"]:not([aria-label])') ||
      document;

    // Only look at the FIRST article (the post body), not comments
    const articles = Array.from(root.querySelectorAll('div[role="article"]'));
    const postArticle = articles[0] || root;

    const normalizeText = (value) =>
      String(value || "")
        .replace(/\s+/g, " ")
        .trim();

    // Button/label text to ignore (English + Vietnamese)
    const ignoreExactTexts = new Set([
      "like",
      "comment",
      "share",
      "send",
      "reels",
      "write a comment",
      "comment as",
      "thích",
      "bình luận",
      "chia sẻ",
      "gửi",
      "facebook",
    ]);

    // Regex patterns for lines that are definitely not post content
    const ignorePatterns = [
      /^\d+\s*(minute|minutes|min|hour|hours|day|days|week|weeks|month|months|year|years|m|h|d|w)$/i, // Relative timestamps
      /^\d+\s*(phút|giờ|ngày|tuần|tháng|năm)$/i, // Vietnamese relative timestamps
      /^(most relevant|new posts|recent activity)$/i, // Feed sort labels
      /^(write a comment|comment as|bình luận với tư cách)/i, // Comment input placeholders
      // CTA / inbox patterns common in Vietnamese FB posts (spam/sales noise)
      /\bib\b/i,
      /\binb\b/i,
      /\binbox\b/i,
      /^(ib|inb|inbox)\s/i,
      /\s(ib|inb|inbox)\s/i,
      /^(ib|inb)\s*(em|mình|mk|mik|a|anh|chị|chú|bác)\b/i,
    ];

    const isVisible = (node) => {
      if (!node) return false;
      const rect = node.getBoundingClientRect();
      const style = window.getComputedStyle(node);
      return (
        rect.width > 0 &&
        rect.height > 0 &&
        style.display !== "none" &&
        style.visibility !== "hidden"
      );
    };

    // Check if a line of text is UI noise that should be excluded from the title
    const isBadLine = (line) => {
      const text = normalizeText(line);
      if (!text) return true; // Empty line
      if (text.length < 3) return true; // Too short to be meaningful
      if (ignoreExactTexts.has(text.toLowerCase())) return true; // Known button label
      if (/^\d+$/.test(text)) return true; // Pure number (like count, etc.)
      return ignorePatterns.some((pattern) => pattern.test(text)); // Matches any ignore pattern
    };

    // Clean raw post text: split into lines, filter noise, deduplicate, join back
    const cleanCandidate = (rawText) => {
      const lines = String(rawText || "")
        .split("\n")
        .map((line) => normalizeText(line))
        .filter((line) => !isBadLine(line));

      if (!lines.length) return "";

      // Remove duplicate lines (FB sometimes renders the same text twice)
      const deduped = [];
      for (const line of lines) {
        if (!deduped.includes(line)) {
          deduped.push(line);
        }
      }

      return deduped.join(" ").trim();
    };

    // Search only within the first article (post body), not comments
    // Selectors ordered by specificity — FB data attributes first, generic fallback last
    const selectors = [
      '[data-ad-rendering-role="story_message"]',
      '[data-ad-comet-preview="message"]',
      '[data-ad-preview="message"]',
      '[dir="auto"]',
    ];

    // Collect all candidate text snippets from the post body
    const candidates = [];
    for (const selector of selectors) {
      for (const node of postArticle.querySelectorAll(selector)) {
        if (!isVisible(node)) continue;

        const text = cleanCandidate(node.innerText || node.textContent || "");
        if (!text) continue;

        candidates.push({
          text,
          length: text.length,
        });
      }

      // Stop at the first selector that yielded any results
      if (candidates.length) break;
    }

    // Last resort: extract from the entire post article element
    if (!candidates.length && isVisible(postArticle)) {
      const text = cleanCandidate(
        postArticle.innerText || postArticle.textContent || "",
      );
      if (text) candidates.push({ text, length: text.length });
    }

    if (!candidates.length) return "";

    // Pick the longest candidate (most complete text extraction)
    candidates.sort((a, b) => b.length - a.length);
    return candidates[0].text;
  });

  // Use the extracted text, or fall back to the title from the feed scan
  return normalizePostTitle(extracted || fallbackTitle);
}

/**
 * Open each candidate post in its own browser tab to verify:
 *   - The actual publish date (via getPostDate)
 *   - The full post title (via getPostTitle)
 *
 * Uses multiple concurrent worker tabs (VERIFY_CONCURRENCY) for speed.
 * Returns both the raw candidate archive AND the filtered recent posts list.
 *
 * @param {BrowserContext} context         - Playwright browser context
 * @param {string} groupName               - Group slug
 * @param {Array} candidatePosts           - Posts discovered from the feed
 * @param {Map} archivedRecentPosts        - Previously known posts for fallback
 * @returns {{ candidateArchive: Array, recentPosts: Array }}
 */
async function verifyCandidatePosts(
  context,
  groupName,
  candidatePosts,
  archivedRecentPosts,
) {
  // If no candidates, just return the existing archived posts
  if (!candidatePosts.length) {
    return {
      candidateArchive: [],
      recentPosts: [...archivedRecentPosts.values()],
    };
  }

  const verifiedRecentPosts = new Map(); // Posts confirmed as recent (within 30 days)
  const candidateArchive = new Map(); // All candidates with verification metadata
  // Spawn worker tabs — up to VERIFY_CONCURRENCY, but no more than the number of candidates
  const workerCount = Math.min(
    VERIFY_CONCURRENCY,
    Math.max(1, candidatePosts.length),
  );
  const pages = [];
  let cursor = 0; // Shared index for distributing work among workers

  // Create worker pages with fast mode (no images/fonts)
  for (let i = 0; i < workerCount; i++) {
    const workerPage = await context.newPage();
    await setupFastPage(workerPage);
    pages.push(workerPage);
  }

  try {
    // Run all worker tabs in parallel, each pulling from the shared cursor
    await Promise.all(
      pages.map((workerPage) =>
        (async () => {
          // Each worker grabs the next unprocessed candidate via cursor++
          while (cursor < candidatePosts.length) {
            const currentIndex = cursor++;
            const entry = candidatePosts[currentIndex];
            const postId = String(entry?.postId || "").trim();
            if (!postId) continue;

            const url =
              entry.url ||
              `https://www.facebook.com/groups/${groupName}/posts/${postId}`;

            try {
              // Navigate to the individual post page
              await workerPage.goto(url, {
                waitUntil: "domcontentloaded",
                timeout: 60000,
              });
              // Wait for the post content to render
              await workerPage
                .waitForSelector(
                  'div[role="article"], div[role="dialog"], div[role="main"], [data-ad-rendering-role="story_message"]',
                  { timeout: 3000 },
                )
                .catch(() => {});
              await workerPage.waitForTimeout(1000);

              // Extract the verified date and title from the post page
              const postDate = await getPostDate(workerPage, groupName, postId);
              const postTitle = await getPostTitle(workerPage, entry.postTitle);
              const parsed = parsePostDate(postDate);

              // Build the verification record
              const verifiedEntry = {
                postId,
                url,
                postTitle,
                feedOrder: Number(entry.feedOrder) || currentIndex + 1,
                verifiedPostDate: parsed ? parsed.toISOString() : "",
                verified: !!parsed,
                within30Days: !!parsed && isWithin30Days(parsed),
                lastChecked: new Date().toISOString(),
              };
              candidateArchive.set(postId, verifiedEntry);

              // Categorize the post based on its verified date
              if (parsed && isWithin30Days(parsed)) {
                // Date verified AND within the last month window — add to recent posts
                verifiedRecentPosts.set(postId, {
                  postId,
                  url,
                  postDate: parsed.toISOString(),
                  postTitle,
                  feedOrder: Number(entry.feedOrder) || currentIndex + 1,
                });
              } else if (!parsed && archivedRecentPosts.has(postId)) {
                // Date couldn't be extracted but we have archived data — use the archived version
                verifiedRecentPosts.set(postId, {
                  ...archivedRecentPosts.get(postId),
                  feedOrder: Number(entry.feedOrder) || currentIndex + 1,
                });
              } else {
                // Skip posts that are not within 30 days and have no recent archived fallback.
                // They will still appear in candidateArchive but not in the 30-day output.
              }
            } catch (error) {
              // Verification failed (page load error, timeout, etc.) — record the failure
              candidateArchive.set(postId, {
                postId,
                url,
                postTitle: normalizePostTitle(entry.postTitle),
                feedOrder: Number(entry.feedOrder) || currentIndex + 1,
                verifiedPostDate: "",
                verified: false,
                within30Days: false,
                lastChecked: new Date().toISOString(),
                error: error.message,
              });
              // Fall back to archived data if available
              if (archivedRecentPosts.has(postId)) {
                verifiedRecentPosts.set(postId, {
                  ...archivedRecentPosts.get(postId),
                  feedOrder: Number(entry.feedOrder) || currentIndex + 1,
                });
              } else {
                // Still include in output so no feed post is silently dropped
                verifiedRecentPosts.set(postId, {
                  postId,
                  url,
                  postDate: "",
                  postTitle: normalizePostTitle(entry.postTitle),
                  feedOrder: Number(entry.feedOrder) || currentIndex + 1,
                });
                console.log(
                  `   warning: could not verify post ${postId}: ${error.message}`,
                );
              }
            } finally {
              // Small delay between requests to avoid rate-limiting
              await workerPage.waitForTimeout(500);
            }
          }
        })(),
      ),
    );
  } finally {
    // Close all worker tabs regardless of success/failure
    await Promise.all(
      pages.map((workerPage) => workerPage.close().catch(() => {})),
    );
  }

  // Build the final return value
  return {
    // candidateArchive: ordered list of all candidates with their verification results
    candidateArchive: candidatePosts.map((entry) => {
      const postId = String(entry?.postId || "").trim();
      const verifiedEntry = candidateArchive.get(postId);
      const archivedEntry = archivedRecentPosts.get(postId);
      const postDate =
        verifiedEntry?.verifiedPostDate || archivedEntry?.postDate || "";
      return {
        postId,
        url:
          entry.url ||
          `https://www.facebook.com/groups/${groupName}/posts/${postId}`,
        postTitle:
          normalizePostTitle(verifiedEntry?.postTitle) ||
          normalizePostTitle(entry.postTitle),
        feedOrder:
          Number(verifiedEntry?.feedOrder) || Number(entry.feedOrder) || 0,
        postDate,
        verifiedPostDate: verifiedEntry?.verifiedPostDate || "",
        verified: !!verifiedEntry?.verified,
        within30Days: !!verifiedEntry?.within30Days,
        lastChecked: verifiedEntry?.lastChecked || "",
        error: verifiedEntry?.error || "",
      };
    }),
    // recentPosts: posts that passed verification and should be included in the output
    recentPosts: [...verifiedRecentPosts.values()],
  };
}

module.exports = {
  getPostDate,
  getPostTitle,
  verifyCandidatePosts,
};

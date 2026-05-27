const { chromium } = require("playwright");
const fs = require("fs");
const path = require("path");

const { extractGroupName, groupUrls } = require("./config/groups");
const { THIRTY_DAYS_MS, parsePostDate } = require("./lib/should_crawl");
const { parseAbsoluteDateToISO } = require("./lib/date_utils");
const {
  loadKnownPosts,
  pruneExpiredKnownPosts,
  saveKnownPosts,
  upsertKnownPost,
} = require("./lib/known_posts");

const GROUP_CONCURRENCY = 1;
const VERIFY_CONCURRENCY = 6;
const MAX_SCROLL_ROUNDS = 450;
const FEED_STABLE_ROUNDS = 30;
const CANDIDATE_POST_LIMIT = 5;

function normalizeUrl(url) {
  return String(url || "").split("?")[0].replace(/\/$/, "");
}

function extractPostIdFromUrl(url) {
  const clean = normalizeUrl(url);

  let match = clean.match(/\/posts\/(\d+)/);
  if (match) return match[1];

  match = clean.match(/\/permalink\/(\d+)/);
  if (match) return match[1];

  match = String(url || "").match(/story_fbid=(\d+)/);
  if (match) return match[1];

  return "";
}

function isWithin30Days(postDate) {
  const parsed = parsePostDate(postDate);
  return !!parsed && Date.now() - parsed.getTime() <= THIRTY_DAYS_MS;
}

function isReasonablePostDate(postDate) {
  const parsed = parsePostDate(postDate);
  if (!parsed) return false;

  const now = Date.now();
  const ts = parsed.getTime();
  const maxFutureMs = 24 * 60 * 60 * 1000;
  const maxPastMs = 365 * 24 * 60 * 60 * 1000 * 2;

  return ts <= now + maxFutureMs && ts >= now - maxPastMs;
}

function isAmbiguousDateText(raw) {
  const text = String(raw || "").replace(/\s+/g, " ").trim();
  if (!text) return true;

  if (/^\d{1,2}[/-]\d{1,2}$/.test(text)) return true;
  if (/^\d{1,2}[/-]\d{1,2}[/-]\d{2}$/.test(text)) return true;
  if (/^\d{1,2}\s+tháng\s+\d{1,2}$/i.test(text)) return true;
  if (/^\d{1,2}\s+tháng\s+\d{1,2}\s+lúc\s+\d{1,2}[:h]\d{2}$/i.test(text)) return true;

  return false;
}

function buildChronologicalGroupUrl(groupUrl) {
  const url = new URL(groupUrl);
  if (!url.pathname.endsWith("/")) {
    url.pathname = `${url.pathname}/`;
  }
  url.searchParams.set("sorting_setting", "CHRONOLOGICAL");
  return url.toString();
}

function loadExistingPostLinks(groupName) {
  const filePath = path.join("data", groupName, "post_links.js");
  if (!fs.existsSync(filePath)) return [];

  try {
    delete require.cache[require.resolve(path.resolve(filePath))];
    const links = require(path.resolve(filePath));
    return Array.isArray(links) ? links : [];
  } catch (error) {
    console.log(`   warning: could not read existing post_links.js for ${groupName}: ${error.message}`);
    return [];
  }
}

function saveJsModule(filePath, value) {
  const content = `module.exports = ${JSON.stringify(value, null, 4)};\n`;
  fs.writeFileSync(filePath, content, "utf8");
}

function normalizePostTitle(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function mergeRecentPost(map, entry, groupName) {
  const postId = String(entry?.postId || entry?.id || "").trim();
  if (!postId) return;

  const rawPostDate = String(entry?.postDate || entry?.post_date || entry?.date || "").trim();
  const parsed = parsePostDate(rawPostDate);
  if (!parsed) return;
  if (Date.now() - parsed.getTime() > THIRTY_DAYS_MS) return;

  const normalizedEntry = {
    postId,
    url: entry?.url || `https://www.facebook.com/groups/${groupName}/posts/${postId}`,
    postDate: parsed.toISOString(),
    postTitle: normalizePostTitle(entry?.postTitle || entry?.title || entry?.post_title || ""),
  };

  const existing = map.get(postId);
  if (!existing) {
    map.set(postId, normalizedEntry);
    return;
  }

  const existingTime = parsePostDate(existing.postDate)?.getTime() || 0;
  if (parsed.getTime() > existingTime) {
    map.set(postId, normalizedEntry);
    return;
  }

  if (!existing.postTitle && normalizedEntry.postTitle) {
    map.set(postId, {
      ...existing,
      postTitle: normalizedEntry.postTitle,
    });
  }
}

function loadArchivedRecentPosts(groupName) {
  const recentPosts = new Map();
  const knownPosts = loadKnownPosts(groupName);

  for (const entry of Object.values(knownPosts.posts || {})) {
    mergeRecentPost(
      recentPosts,
      {
        postId: entry.postId,
        url: entry.postUrl,
        postDate: entry.postDate,
      },
      groupName,
    );
  }

  for (const entry of loadExistingPostLinks(groupName)) {
    mergeRecentPost(recentPosts, entry, groupName);
  }

  const statePath = path.join("data", groupName, "post_state.json");
  if (fs.existsSync(statePath)) {
    try {
      const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
      for (const [postId, meta] of Object.entries(state || {})) {
        mergeRecentPost(
          recentPosts,
          {
            postId,
            url: meta?.url || `https://www.facebook.com/groups/${groupName}/posts/${postId}`,
            postDate: meta?.post_date || "",
          },
          groupName,
        );
      }
    } catch (error) {
      console.log(`   warning: could not read post_state.json for ${groupName}: ${error.message}`);
    }
  }

  const postsDir = path.join("data", groupName, "posts");
  if (fs.existsSync(postsDir)) {
    for (const file of fs.readdirSync(postsDir)) {
      if (!file.endsWith(".json")) continue;

      const filePath = path.join(postsDir, file);
      try {
        const post = JSON.parse(fs.readFileSync(filePath, "utf8"));
        mergeRecentPost(recentPosts, post, groupName);
      } catch (error) {
        console.log(`   warning: could not read archived post ${filePath}: ${error.message}`);
      }
    }
  }

  return recentPosts;
}

function saveKnownPostsFromDiscovery(groupName, recentPosts) {
  const registry = loadKnownPosts(groupName);
  const now = new Date().toISOString();

  for (const entry of recentPosts) {
    upsertKnownPost(groupName, registry, entry, {
      lastSeenAt: now,
    });
  }

  pruneExpiredKnownPosts(registry);
  saveKnownPosts(groupName, registry);
}

async function extractVisiblePostCandidates(page, groupName) {
  return await page.evaluate((currentGroupName) => {
    const normalizeHref = (href) => {
      try {
        return new URL(href, location.origin).toString();
      } catch {
        return href || "";
      }
    };

    const extractPostId = (href) => {
      const clean = String(href || "");

      let match = clean.match(/\/posts\/(\d+)/);
      if (match) return match[1];

      match = clean.match(/\/permalink\/(\d+)/);
      if (match) return match[1];

      match = clean.match(/story_fbid=(\d+)/);
      if (match) return match[1];

      return "";
    };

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

    const normalizeText = (value) => String(value || "").replace(/\s+/g, " ").trim();

    const ignoredExactTexts = new Set([
      "like",
      "comment",
      "share",
      "send",
      "reels",
      "thích",
      "bình luận",
      "chia sẻ",
      "gửi",
    ]);

    const isLikelyTitleLine = (text) => {
      const normalized = normalizeText(text);
      if (!normalized) return false;

      const lowered = normalized.toLowerCase();
      if (ignoredExactTexts.has(lowered)) return false;
      if (normalized.length < 5) return false;
      if (/^\d+$/.test(normalized)) return false;
      if (/^\d+\s*(phút|giờ|ngày|tuần|tháng|năm|m|h|d|w)$/i.test(lowered)) return false;
      if (/^(most relevant|new posts|recent activity)$/i.test(lowered)) return false;

      return true;
    };

    const extractPostTitleFromArticle = (article) => {
      const selectors = [
        '[data-ad-comet-preview="message"]',
        '[data-ad-preview="message"]',
        '[data-ad-rendering-role="story_message"]',
        'div[dir="auto"]',
        'span[dir="auto"]',
      ];

      const pushLines = (bucket, rawText) => {
        const lines = String(rawText || "")
          .split("\n")
          .map((line) => normalizeText(line))
          .filter((line) => isLikelyTitleLine(line));

        for (const line of lines) {
          if (!bucket.includes(line)) {
            bucket.push(line);
          }
        }
      };

      const lines = [];
      for (const selector of selectors) {
        for (const node of article.querySelectorAll(selector)) {
          if (!isVisible(node)) continue;
          pushLines(lines, node.innerText || node.textContent || "");
          if (lines.length >= 5) break;
        }
        if (lines.length >= 5) break;
      }

      if (!lines.length) {
        pushLines(lines, article.innerText || article.textContent || "");
      }

      return lines[0] || "";
    };

    const getBestPostLinkFromArticle = (article) => {
      const anchors = Array.from(article.querySelectorAll("a"));
      const candidates = [];

      for (const anchor of anchors) {
        const href = normalizeHref(anchor.getAttribute("href") || anchor.href || "");
        if (!href) continue;

        const isGroupPostHref =
          href.includes("/groups/") ||
          href.includes("/permalink/") ||
          href.includes("story_fbid=") ||
          href.includes("permalink.php") ||
          href.includes("story.php");

        if (!isGroupPostHref) continue;

        const postId = extractPostId(href);
        if (!postId) continue;

        let score = 0;
        if (href.includes(`/groups/${currentGroupName}/posts/${postId}`)) score += 10;
        if (href.includes(`/posts/${postId}`)) score += 8;
        if (href.includes(`/permalink/${postId}`)) score += 6;
        if (!href.includes("comment_id=")) score += 4;
        if (!href.includes("reply_comment_id=")) score += 4;
        if (isVisible(anchor)) score += 2;

        candidates.push({
          postId,
          href,
          score,
        });
      }

      if (!candidates.length) return null;
      candidates.sort((a, b) => b.score - a.score);
      return candidates[0];
    };

    const articles = Array.from(document.querySelectorAll('div[role="article"]'));
    const results = [];
    const seen = new Set();

    for (const article of articles) {
      const bestLink = getBestPostLinkFromArticle(article);
      if (!bestLink) continue;
      if (seen.has(bestLink.postId)) continue;

      seen.add(bestLink.postId);
      results.push({
        postId: bestLink.postId,
        url: `https://www.facebook.com/groups/${currentGroupName}/posts/${bestLink.postId}`,
        postTitle: extractPostTitleFromArticle(article),
      });
    }

    return results;
  }, groupName);
}

async function setGroupToNewPostsStrict(page) {
  const targetTexts = ["New posts", "Bài viết mới"];
  const openerTexts = [
    "Most relevant",
    "Phù hợp nhất",
    "Recent activity",
    "Hoạt động gần đây",
    "New posts",
    "Bài viết mới",
  ];

  async function readCurrentSortLabel() {
    return await page.evaluate((texts) => {
      const loweredTargets = texts.map((text) => text.toLowerCase());
      const nodes = Array.from(document.querySelectorAll('div[role="button"], span, div'));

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
        const text = (node.innerText || node.textContent || "").replace(/\s+/g, " ").trim();
        if (!text || !isVisible(node)) return false;

        const lowered = text.toLowerCase();
        return loweredTargets.some((target) => lowered === target || lowered.includes(target));
      });

      return hit ? (hit.innerText || hit.textContent || "").replace(/\s+/g, " ").trim() : "";
    }, openerTexts);
  }

  async function clickText(texts, selectors) {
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

    return await page.evaluate((candidateTexts) => {
      const loweredTargets = candidateTexts.map((text) => text.toLowerCase());
      const nodes = Array.from(
        document.querySelectorAll('div[role="button"], div[role="menuitem"], div[role="option"], span, div'),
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
        const text = (node.innerText || node.textContent || "").replace(/\s+/g, " ").trim();
        if (!text || !isVisible(node)) return false;

        const lowered = text.toLowerCase();
        return loweredTargets.some((target) => lowered === target || lowered.includes(target));
      });

      if (!hit) return "";
      hit.click();
      return (hit.innerText || hit.textContent || "").replace(/\s+/g, " ").trim();
    }, texts);
  }

  const initialLabel = await readCurrentSortLabel();
  if (
    initialLabel.toLowerCase().includes("new posts") ||
    initialLabel.toLowerCase().includes("bài viết mới")
  ) {
    console.log(`   confirmed feed sort = ${initialLabel}`);
    return true;
  }

  const opener = await clickText(openerTexts, ['div[role="button"]', "span"]);
  if (!opener) {
    console.log("   sort control not found, cannot verify New posts");
    return false;
  }

  await page.waitForTimeout(1200);

  const option = await clickText(
    targetTexts,
    ['div[role="menuitem"]', 'div[role="option"]', 'div[role="button"]', "span"],
  );

  await page.waitForTimeout(2500);

  const finalLabel = await readCurrentSortLabel();
  const confirmed =
    finalLabel.toLowerCase().includes("new posts") ||
    finalLabel.toLowerCase().includes("bài viết mới");

  if (confirmed) {
    console.log(`   confirmed feed sort = ${finalLabel}`);
    return true;
  }

  console.log(
    `   could not confirm New posts | opener=${opener || "-"} | option=${option || "-"} | final=${finalLabel || "-"}`,
  );
  return false;
}

async function setupFastPage(page) {
  await page.route("**/*", (route) => {
    if (["image", "media", "font"].includes(route.request().resourceType())) {
      return route.abort();
    }
    route.continue();
  });
}

async function getFeedStats(page) {
  return await page.evaluate(() => ({
    articleCount: document.querySelectorAll('div[role="article"]').length,
    scrollHeight: Math.max(document.body?.scrollHeight || 0, document.documentElement?.scrollHeight || 0),
    viewportHeight: window.innerHeight || 0,
  }));
}

async function waitForFeedAdvance(page, beforeStats, timeoutMs = 2400) {
  const deadline = Date.now() + timeoutMs;
  let latestStats = beforeStats;
  let stablePolls = 0;

  while (Date.now() < deadline) {
    await page.waitForTimeout(250);
    latestStats = await getFeedStats(page);

    const articleIncreased = latestStats.articleCount > beforeStats.articleCount;
    const heightIncreased = latestStats.scrollHeight > beforeStats.scrollHeight;

    if (articleIncreased || heightIncreased) {
      stablePolls = 0;
      continue;
    }

    stablePolls += 1;
    if (stablePolls >= 3) {
      break;
    }
  }

  return latestStats;
}

async function collectCandidatePosts(page, groupUrl, archivedRecentPosts) {
  const groupName = extractGroupName(groupUrl) || "unknown_group";
  console.log(`\nScanning candidate posts from: ${groupUrl}`);

  const chronologicalUrl = buildChronologicalGroupUrl(groupUrl);
  await page.goto(chronologicalUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
  await page.waitForTimeout(5000);

  const sortConfirmed = await setGroupToNewPostsStrict(page);
  if (!sortConfirmed) {
    console.log("   warning: feed sort is not confirmed as New posts");
  }

  const candidates = new Map();

  let stableRounds = 0;
  let noGrowthRounds = 0;

  for (let scrollCount = 0; scrollCount < MAX_SCROLL_ROUNDS; scrollCount++) {
    const beforeStats = await getFeedStats(page);
    const visiblePosts = await extractVisiblePostCandidates(page, groupName);

    let newCandidates = 0;
    for (const entry of visiblePosts) {
      const postId = String(entry?.postId || "").trim();
      if (!postId) continue;
      if (candidates.has(postId)) continue;

      candidates.set(postId, {
        postId,
        url: normalizeUrl(entry.url) || `https://www.facebook.com/groups/${groupName}/posts/${postId}`,
        postTitle: normalizePostTitle(entry.postTitle),
        feedOrder: candidates.size + 1,
      });
      newCandidates += 1;

      if (candidates.size >= CANDIDATE_POST_LIMIT) {
        break;
      }
    }

    console.log(
      `   scroll ${scrollCount + 1}: visible=${visiblePosts.length}, candidates_total=${candidates.size}, new_candidates=${newCandidates}, articles=${beforeStats.articleCount}`,
    );

    if (candidates.size >= CANDIDATE_POST_LIMIT) {
      console.log(`   stop: reached candidate limit ${CANDIDATE_POST_LIMIT}`);
      break;
    }

    stableRounds = newCandidates === 0 ? stableRounds + 1 : 0;

    await page.evaluate((viewportHeight) => {
      window.scrollBy(0, Math.max(viewportHeight * 2.5, 1800));
    }, beforeStats.viewportHeight || 900);

    const afterStats = await waitForFeedAdvance(page, beforeStats, 2400);
    const domGrew =
      afterStats.articleCount > beforeStats.articleCount ||
      afterStats.scrollHeight > beforeStats.scrollHeight;

    noGrowthRounds = domGrew ? 0 : noGrowthRounds + 1;

    if (stableRounds >= FEED_STABLE_ROUNDS && noGrowthRounds >= 12) {
      console.log("   stop: feed candidate discovery stabilized");
      break;
    }
  }

  return [...candidates.values()];
}

async function getPostDate(page, groupName, postId) {
  const exactSelector = [
    `a[href*="/groups/${groupName}/posts/${postId}"]:not([href*="comment_id="]):not([href*="reply_comment_id="])`,
    `a[href*="/posts/${postId}"]:not([href*="comment_id="]):not([href*="reply_comment_id="])`,
    `a[href*="/permalink/${postId}"]:not([href*="comment_id="]):not([href*="reply_comment_id="])`,
    `a[href*="story_fbid=${postId}"]:not([href*="comment_id="]):not([href*="reply_comment_id="])`,
    `a[href*="${postId}"]:not([href*="comment_id="]):not([href*="reply_comment_id="])`,
  ].join(", ");

  const dateFromScripts = await page.evaluate((currentPostId) => {
    const scripts = Array.from(document.scripts || []);
    const candidates = [];

    for (const script of scripts) {
      const txt = script.textContent || "";
      if (!txt || !txt.includes(currentPostId)) continue;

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

    const ts = candidates.find((value) => value > 1000000000 && value < 9999999999);
    return ts ? new Date(ts * 1000).toISOString() : "";
  }, postId);

  if (dateFromScripts && isReasonablePostDate(dateFromScripts)) return dateFromScripts;

  const directDate = await page.evaluate(({ exactSelector }) => {
    const root = document.querySelector('div[role="dialog"]:not([aria-label])') || document;
    const anchors = Array.from(root.querySelectorAll(exactSelector));

    for (const anchor of anchors) {
      const timeEl = anchor.matches("time") ? anchor : anchor.querySelector("time");
      if (timeEl) {
        const datetime = (timeEl.getAttribute("datetime") || "").trim();
        if (datetime) return { source: "time-datetime", value: datetime };

        const timeText = (timeEl.textContent || "").trim();
        if (timeText) return { source: "time-text", value: timeText };
      }

      const aria = (anchor.getAttribute("aria-label") || "").trim();
      if (aria) return { source: "aria-label", value: aria };

      const title = (anchor.getAttribute("title") || "").trim();
      if (title) return { source: "title", value: title };

      const text = (anchor.innerText || "").trim();
      if (text) return { source: "anchor-text", value: text };
    }

    return null;
  }, { exactSelector });

  if (directDate?.source === "time-datetime") {
    const parsedDirectDate = parseAbsoluteDateToISO(directDate.value);
    if (parsedDirectDate && isReasonablePostDate(parsedDirectDate)) return parsedDirectDate;
  }

  if (directDate?.value && !isAmbiguousDateText(directDate.value)) {
    const parsedDirectDate = parseAbsoluteDateToISO(directDate.value);
    if (parsedDirectDate && isReasonablePostDate(parsedDirectDate)) return parsedDirectDate;
  }

  const candidate = page.locator(exactSelector).first();
  if (await candidate.count()) {
    try {
      await candidate.scrollIntoViewIfNeeded().catch(() => {});
      await page.waitForTimeout(300);
      await candidate.hover();
      await page.waitForTimeout(1200);

      const tooltip = page.locator('[role="tooltip"]').last();
      const tooltipText = (await tooltip.innerText().catch(() => "")).trim();
      if (!isAmbiguousDateText(tooltipText)) {
        const parsedTooltip = parseAbsoluteDateToISO(tooltipText);
        if (parsedTooltip && isReasonablePostDate(parsedTooltip)) return parsedTooltip;
      }
    } catch {}
  }

  return "";
}

async function getPostTitle(page, fallbackTitle = "") {
  const extracted = await page.evaluate(() => {
    const root = document.querySelector('div[role="dialog"]:not([aria-label])') || document;

    // Only look at the FIRST article (the post body), not comments
    const articles = Array.from(root.querySelectorAll('div[role="article"]'));
    const postArticle = articles[0] || root;

    const normalizeText = (value) => String(value || "").replace(/\s+/g, " ").trim();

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
    ]);

    const ignorePatterns = [
      /^\d+\s*(minute|minutes|min|hour|hours|day|days|week|weeks|month|months|year|years|m|h|d|w)$/i,
      /^\d+\s*(phút|giờ|ngày|tuần|tháng|năm)$/i,
      /^(most relevant|new posts|recent activity)$/i,
      /^(write a comment|comment as|bình luận với tư cách)/i,
      // CTA / inbox patterns common in Vietnamese FB posts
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

    const isBadLine = (line) => {
      const text = normalizeText(line);
      if (!text) return true;
      if (text.length < 3) return true;
      if (ignoreExactTexts.has(text.toLowerCase())) return true;
      if (/^\d+$/.test(text)) return true;
      return ignorePatterns.some((pattern) => pattern.test(text));
    };

    const cleanCandidate = (rawText) => {
      const lines = String(rawText || "")
        .split("\n")
        .map((line) => normalizeText(line))
        .filter((line) => !isBadLine(line));

      if (!lines.length) return "";

      const deduped = [];
      for (const line of lines) {
        if (!deduped.includes(line)) {
          deduped.push(line);
        }
      }

      return deduped.join(" ").trim();
    };

    // Search only within the first article (post body), not comments
    const selectors = [
      '[data-ad-rendering-role="story_message"]',
      '[data-ad-comet-preview="message"]',
      '[data-ad-preview="message"]',
      '[dir="auto"]',
    ];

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

      if (candidates.length) break;
    }

    if (!candidates.length && isVisible(postArticle)) {
      const text = cleanCandidate(postArticle.innerText || postArticle.textContent || "");
      if (text) candidates.push({ text, length: text.length });
    }

    if (!candidates.length) return "";

    candidates.sort((a, b) => b.length - a.length);
    return candidates[0].text;
  });

  return normalizePostTitle(extracted || fallbackTitle);
}

async function verifyCandidatePosts(context, groupName, candidatePosts, archivedRecentPosts) {
  if (!candidatePosts.length) {
    return {
      candidateArchive: [],
      recentPosts: [...archivedRecentPosts.values()],
    };
  }

  const verifiedRecentPosts = new Map();
  const candidateArchive = new Map();
  const workerCount = Math.min(VERIFY_CONCURRENCY, Math.max(1, candidatePosts.length));
  const pages = [];
  let cursor = 0;

  for (let i = 0; i < workerCount; i++) {
    const workerPage = await context.newPage();
    await setupFastPage(workerPage);
    pages.push(workerPage);
  }

  try {
    await Promise.all(
      pages.map((workerPage) =>
        (async () => {
          while (cursor < candidatePosts.length) {
            const currentIndex = cursor++;
            const entry = candidatePosts[currentIndex];
            const postId = String(entry?.postId || "").trim();
            if (!postId) continue;

            const url = entry.url || `https://www.facebook.com/groups/${groupName}/posts/${postId}`;

            try {
              await workerPage.goto(url, { waitUntil: "domcontentloaded", timeout: 60000 });
              await workerPage
                .waitForSelector(
                  'div[role="article"], div[role="dialog"], div[role="main"], [data-ad-rendering-role="story_message"]',
                  { timeout: 3000 },
                )
                .catch(() => {});
              await workerPage.waitForTimeout(1000);

              const postDate = await getPostDate(workerPage, groupName, postId);
              const postTitle = await getPostTitle(workerPage, entry.postTitle);
              const parsed = parsePostDate(postDate);
              const verifiedEntry = {
                postId,
                url,
                postTitle,
                feedOrder: Number(entry.feedOrder) || currentIndex + 1,
                verifiedPostDate: parsed ? parsed.toISOString() : "",
                verified: !!parsed,
                within30Days: !!parsed && Date.now() - parsed.getTime() <= THIRTY_DAYS_MS,
                lastChecked: new Date().toISOString(),
              };
              candidateArchive.set(postId, verifiedEntry);

              if (parsed && Date.now() - parsed.getTime() <= THIRTY_DAYS_MS) {
                verifiedRecentPosts.set(postId, {
                  postId,
                  url,
                  postDate: parsed.toISOString(),
                  postTitle,
                  feedOrder: Number(entry.feedOrder) || currentIndex + 1,
                });
              } else if (!parsed && archivedRecentPosts.has(postId)) {
                verifiedRecentPosts.set(postId, {
                  ...archivedRecentPosts.get(postId),
                  feedOrder: Number(entry.feedOrder) || currentIndex + 1,
                });
              } else {
                // Include all feed candidates regardless of date - prevents missing posts
                verifiedRecentPosts.set(postId, {
                  postId,
                  url,
                  postDate: parsed ? parsed.toISOString() : "",
                  postTitle,
                  feedOrder: Number(entry.feedOrder) || currentIndex + 1,
                });
              }
            } catch (error) {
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
                console.log(`   warning: could not verify post ${postId}: ${error.message}`);
              }
            } finally {
              await workerPage.waitForTimeout(500);
            }
          }
        })(),
      ),
    );
  } finally {
    await Promise.all(pages.map((workerPage) => workerPage.close().catch(() => {})));
  }

  return {
    candidateArchive: candidatePosts.map((entry) => {
      const postId = String(entry?.postId || "").trim();
      const verifiedEntry = candidateArchive.get(postId);
      return {
        postId,
        url: entry.url || `https://www.facebook.com/groups/${groupName}/posts/${postId}`,
        postTitle:
          normalizePostTitle(verifiedEntry?.postTitle) || normalizePostTitle(entry.postTitle),
        feedOrder: Number(verifiedEntry?.feedOrder) || Number(entry.feedOrder) || 0,
        verifiedPostDate: verifiedEntry?.verifiedPostDate || "",
        verified: !!verifiedEntry?.verified,
        within30Days: !!verifiedEntry?.within30Days,
        lastChecked: verifiedEntry?.lastChecked || "",
        error: verifiedEntry?.error || "",
      };
    }),
    recentPosts: [...verifiedRecentPosts.values()],
  };
}

async function scanGroup(context, page, groupUrl) {
  const groupName = extractGroupName(groupUrl) || "unknown_group";
  const archivedRecentPosts = loadArchivedRecentPosts(groupName);
  const candidatePosts = await collectCandidatePosts(page, groupUrl, archivedRecentPosts);

  console.log(`   verifying ${candidatePosts.length} candidate posts for ${groupName}`);
  const { candidateArchive, recentPosts } = await verifyCandidatePosts(
    context,
    groupName,
    candidatePosts,
    archivedRecentPosts,
  );
  const finalPosts = recentPosts;

  finalPosts.sort((a, b) => {
    const leftOrder = Number(a.feedOrder) || Number.MAX_SAFE_INTEGER;
    const rightOrder = Number(b.feedOrder) || Number.MAX_SAFE_INTEGER;
    if (leftOrder !== rightOrder) return leftOrder - rightOrder;

    const leftDate = parsePostDate(a.postDate)?.getTime() || 0;
    const rightDate = parsePostDate(b.postDate)?.getTime() || 0;
    return rightDate - leftDate;
  });

  finalPosts.forEach((entry, index) => {
    entry.order = index + 1;
    entry.postTitle = normalizePostTitle(entry.postTitle);
    entry.feedOrder = Number(entry.feedOrder) || entry.order;
  });

  const groupFolder = path.join("data", groupName);
  if (!fs.existsSync(groupFolder)) {
    fs.mkdirSync(groupFolder, { recursive: true });
  }

  saveJsModule(path.join(groupFolder, "post_candidates.js"), candidateArchive);

  const existingPosts = loadExistingPostLinks(groupName);
  if (finalPosts.length === 0 && existingPosts.length > 0) {
    console.log(
      `   warning: extracted 0 posts for ${groupName}, keeping existing archive with ${existingPosts.length} posts`,
    );
    return;
  }

  saveJsModule(path.join(groupFolder, "post_links.js"), finalPosts);
  saveKnownPostsFromDiscovery(groupName, finalPosts);

  console.log(`Saved ${finalPosts.length} recent posts to data/${groupName}/post_links.js`);
  console.log(`Updated discovery registry at data/${groupName}/known_posts.json`);
  console.log(`Saved ${candidateArchive.length} scanned candidates to data/${groupName}/post_candidates.js`);
  finalPosts.slice(0, 10).forEach((entry, index) => {
    console.log(`   [${index + 1}] ${entry.postId} | ${entry.postDate}`);
  });

  if (finalPosts.length > 0) {
    const oldest = finalPosts[finalPosts.length - 1];
    console.log(`   oldest recent captured: ${oldest.postId} | ${oldest.postDate}`);

    if (candidatePosts.length >= CANDIDATE_POST_LIMIT && isWithin30Days(oldest.postDate)) {
      console.log(
        `   warning: hit candidate limit ${CANDIDATE_POST_LIMIT} and oldest verified post is still within 30 days; group may have more recent posts`,
      );
    }
  }
}

(async () => {
  const browser = await chromium.launch({
    headless: false,
  });

  try {
    if (!fs.existsSync("data")) fs.mkdirSync("data");

    const workerCount = Math.min(GROUP_CONCURRENCY, Math.max(1, groupUrls.length));
    let cursor = 0;

    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        const context = await browser.newContext({
          storageState: "storageState.json",
          userAgent:
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
          viewport: { width: 1440, height: 900 },
        });

        const page = await context.newPage();
        await setupFastPage(page);

        try {
          while (cursor < groupUrls.length) {
            const currentIndex = cursor++;
            await scanGroup(context, page, groupUrls[currentIndex]);
            await page.waitForTimeout(1500);
          }
        } finally {
          await context.close();
        }
      }),
    );
  } catch (error) {
    console.error("Error:", error.message);
  } finally {
    await browser.close();
  }
})();

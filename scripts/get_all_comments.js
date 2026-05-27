const { chromium } = require("playwright");
const fs = require("fs");
const path = require("path");
const { groupNames: configuredGroupNames } = require("./config/groups");
const { csvEscape } = require("./lib/csv");
const {
  ensureGroupDir,
  ensurePerPostCommentsDir,
  getPerPostCommentsDir,
  loadLinksForGroup,
  loadPostState,
  savePostState,
} = require("./lib/post_state");
const {
  parsePostDate,
  getIncrementalDecision,
  THIRTY_DAYS_MS,
} = require("./lib/should_crawl");
const {
  loadKnownPosts,
  pruneExpiredKnownPosts,
  saveKnownPosts,
  upsertKnownPost,
} = require("./lib/known_posts");
const {
  isLikelyRelativeTime,
  looksLikeAbsoluteDate,
  parseAbsoluteDateToFormatted,
  parseAbsoluteDateToISO,
  parseRelativeDateToFormatted,
} = require("./lib/date_utils");

const COMMENT_CONCURRENCY = 6;
const COMMENT_RETRY_PASSES = 2;
const GROUP_ONLY = String(process.env.GROUP_ONLY || "").trim();
const POST_IDS_ONLY = new Set(
  String(process.env.POST_IDS_ONLY || "")
    .split(",")
    .map((value) => String(value || "").trim())
    .filter(Boolean),
);

function normalizeCount(value) {
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? Math.floor(num) : 0;
}

function isArchiveRowCountAcceptable(rowCount, expectedCount) {
  const actualRows = normalizeCount(rowCount);
  const expectedRows = normalizeCount(expectedCount);

  if (expectedRows <= 0) {
    return actualRows <= 0;
  }

  if (expectedRows <= 3) {
    return actualRows >= expectedRows;
  }

  const tolerance = Math.max(2, Math.ceil(expectedRows * 0.1));
  return actualRows >= Math.max(1, expectedRows - tolerance);
}

function getPerPostCommentsPath(groupName, postId) {
  return path.join(getPerPostCommentsDir(groupName), `${postId}.csv`);
}

function getCommentArchiveStatus(groupName, postId) {
  const filePath = getPerPostCommentsPath(groupName, postId);
  if (!fs.existsSync(filePath)) {
    return { valid: false, reason: "missing", path: filePath, rowCount: 0 };
  }

  try {
    const raw = fs.readFileSync(filePath, "utf8").replace(/^\ufeff/, "");
    const lines = raw.split(/\r?\n/).filter(Boolean);
    const header = lines[0] || "";

    if (!header.startsWith("Date,Comment_ID,Reply_To_ID,Post_URL,Content")) {
      return {
        valid: false,
        reason: "invalid_header",
        path: filePath,
        rowCount: 0,
      };
    }

    const rowCount = Math.max(0, lines.length - 1);
    const emptyDateCount = lines
      .slice(1)
      .reduce(
        (count, line) => (line.startsWith('"","') ? count + 1 : count),
        0,
      );
    const hasRows = rowCount > 0;
    return {
      valid: hasRows && emptyDateCount === 0,
      reason: !hasRows ? "header_only" : emptyDateCount > 0 ? "empty_date" : "ok",
      path: filePath,
      rowCount,
      emptyDateCount,
    };
  } catch (error) {
    return {
      valid: false,
      reason: "unreadable",
      path: filePath,
      error: error.message,
      rowCount: 0,
    };
  }
}

function getArchiveExpectedRowCount(meta, previousState) {
  const candidates = [
    normalizeCount(meta?.commentCount),
    normalizeCount(previousState?.comment_count),
    normalizeCount(previousState?.last_seen_comment_count),
    normalizeCount(previousState?.last_crawled_row_count),
  ].filter((value) => value > 0);

  return candidates.length ? Math.max(...candidates) : 0;
}

function isCommentArchiveIncomplete(archiveStatus, meta, previousState) {
  if (!archiveStatus?.valid) return true;

  const rowCount = normalizeCount(archiveStatus.rowCount);
  const expectedCount = getArchiveExpectedRowCount(meta, previousState);
  return !isArchiveRowCountAcceptable(rowCount, expectedCount);
}

function isRecentTrackedPost(postEntry, state) {
  const postId = String(postEntry?.postId || "").trim();
  if (!postId) return false;

  const dateText = postEntry?.postDate || state?.[postId]?.post_date || "";
  const parsedDate = parsePostDate(dateText);
  if (!parsedDate) return false;

  return Date.now() - parsedDate.getTime() <= THIRTY_DAYS_MS;
}

function getRetryCommentTargets(groupName, links, state, failedPostIds = []) {
  const failedSet = new Set(
    failedPostIds.map((postId) => String(postId || "").trim()).filter(Boolean),
  );

  return links.filter((postEntry) => {
    const postId = String(postEntry?.postId || "").trim();
    if (!postId) return false;
    if (!isRecentTrackedPost(postEntry, state)) return false;

    const archive = getCommentArchiveStatus(groupName, postId);
    const previousState = state?.[postId];
    return (
      failedSet.has(postId) ||
      isCommentArchiveIncomplete(archive, postEntry, previousState)
    );
  });
}

function savePostComments(groupName, postId, rows) {
  ensureGroupDir(groupName);
  ensurePerPostCommentsDir(groupName);

  const outputPath = getPerPostCommentsPath(groupName, postId);
  const header = "\ufeffDate,Comment_ID,Reply_To_ID,Post_URL,Content\n";
  const body = rows
    .map((row) =>
      [
        csvEscape(row.date),
        csvEscape(row.commentId),
        csvEscape(row.replyToId),
        csvEscape(row.postUrl),
        csvEscape(row.text),
      ].join(","),
    )
    .join("\n");

  fs.writeFileSync(outputPath, header + body, "utf8");
  return outputPath;
}

function mergeGroupComments(groupName) {
  ensureGroupDir(groupName);
  ensurePerPostCommentsDir(groupName);

  const perPostDir = getPerPostCommentsDir(groupName);
  const mergedPath = path.resolve(
    __dirname,
    `../data/${groupName}/comments.csv`,
  );
  const header = "\ufeffDate,Comment_ID,Reply_To_ID,Post_URL,Content\n";

  const files = fs
    .readdirSync(perPostDir)
    .filter((file) => file.endsWith(".csv"))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

  const uniqueRows = new Set();
  for (const file of files) {
    const filePath = path.join(perPostDir, file);
    const content = fs.readFileSync(filePath, "utf8").replace(/^\ufeff/, "");
    const lines = content.split(/\r?\n/).filter(Boolean);
    for (const line of lines.slice(1)) {
      if (!line) continue;
      uniqueRows.add(line);
    }
  }

  fs.writeFileSync(mergedPath, header + [...uniqueRows].join("\n"), "utf8");
  return mergedPath;
}

function updateStateAfterScan(
  state,
  postId,
  meta,
  crawled,
  archiveRowCount = 0,
  archiveComplete = false,
) {
  const previous =
    state[postId] && typeof state[postId] === "object" ? state[postId] : {};

  const normalizedRowCount = normalizeCount(archiveRowCount);
  // Facebook often doesn't display "X bình luận" text when navigating directly
  // to a post URL, so meta.commentCount is frequently 0. Fall back to the actual
  // crawled row count so we have a meaningful baseline for incremental detection.
  const effectiveCommentCount =
    normalizeCount(meta.commentCount) || (crawled ? normalizedRowCount : 0);

  state[postId] = {
    ...previous,
    last_checked: new Date().toISOString(),
    last_seen_comment_count: effectiveCommentCount,
    post_date: meta.postDate || previous.post_date || "",
  };

  if (crawled) {
    state[postId].last_crawled_row_count = normalizedRowCount;
    state[postId].last_archive_complete = archiveComplete;
    state[postId].last_archive_expected_count = effectiveCommentCount;

    if (archiveComplete) {
      state[postId].comment_count = effectiveCommentCount;
    } else {
      const previousReliableCount = normalizeCount(previous.comment_count);
      state[postId].comment_count = Math.max(
        previousReliableCount,
        normalizedRowCount,
      );
    }
  }
}

function updateKnownPostsAfterScan(groupName, registry, postId, meta, crawled) {
  const previous = registry.posts?.[postId] || {};
  const now = new Date().toISOString();
  const nextCommentCount = normalizeCount(meta.commentCount);

  upsertKnownPost(groupName, registry, {
    ...previous,
    postId,
    postUrl: meta.url,
    postDate: meta.postDate || previous.postDate || "",
    lastSeenAt: previous.lastSeenAt || now,
    lastCheckedAt: now,
    commentCount: crawled
      ? nextCommentCount
      : (previous.commentCount ?? nextCommentCount),
  });
}

async function clickAll(page, selectors, waitTime = 800) {
  let totalClicked = 0;

  for (const selector of selectors) {
    const buttons = await page.locator(selector).all();

    for (const button of buttons) {
      try {
        const visible = await button.isVisible().catch(() => false);
        if (!visible) continue;

        await button.click({ force: true });
        totalClicked += 1;
        await page.waitForTimeout(waitTime);
      } catch {}
    }
  }

  return totalClicked;
}

async function getDialogStats(page) {
  return await page.evaluate(() => {
    const getDivChildren = (node) =>
      Array.from(node.children).filter((el) => el.tagName === "DIV");

    const findFirstDivContainingHtmlDiv = (node) => {
      const divChildren = getDivChildren(node);

      for (const child of divChildren) {
        if (child.classList.contains("html-div")) return child;
      }

      for (const child of divChildren) {
        const found = findFirstDivContainingHtmlDiv(child);
        if (found) return found;
      }

      return null;
    };

    const dialog = document.querySelector(
      'div[role="dialog"]:not([aria-label])',
    );
    if (!dialog) {
      return {
        found: false,
        commentCount: 0,
        scrollTop: 0,
        scrollHeight: 0,
        clientHeight: 0,
        moreButtons: 0,
      };
    }

    const firstDivContainsHtmlDiv = findFirstDivContainingHtmlDiv(dialog);
    if (!firstDivContainsHtmlDiv) {
      return {
        found: false,
        commentCount: 0,
        scrollTop: 0,
        scrollHeight: 0,
        clientHeight: 0,
        moreButtons: 0,
      };
    }

    const secondDivLevel1 = getDivChildren(firstDivContainsHtmlDiv)[1];
    if (!secondDivLevel1) {
      return {
        found: false,
        commentCount: 0,
        scrollTop: 0,
        scrollHeight: 0,
        clientHeight: 0,
        moreButtons: 0,
      };
    }

    const commentCount = dialog.querySelectorAll('div[role="article"]').length;

    const clickableNodes = Array.from(
      dialog.querySelectorAll('div[role="button"], span, div'),
    );

    const moreButtons = clickableNodes.filter((node) => {
      const text = node.innerText?.replace(/\s+/g, " ").trim() || "";
      return (
        /Xem thêm bình luận/i.test(text) ||
        /View more comments/i.test(text) ||
        /Xem các bình luận trước/i.test(text) ||
        /Xem thêm phản hồi/i.test(text) ||
        /View more replies/i.test(text) ||
        /Xem phản hồi trước/i.test(text) ||
        /Xem tất cả \d+ phản hồi/i.test(text) ||
        /View all \d+ replies/i.test(text)
      );
    }).length;

    return {
      found: true,
      commentCount,
      scrollTop: secondDivLevel1.scrollTop,
      scrollHeight: secondDivLevel1.scrollHeight,
      clientHeight: secondDivLevel1.clientHeight,
      moreButtons,
    };
  });
}

async function expandAllReplies(page, maxRounds = 8) {
  for (let round = 0; round < maxRounds; round++) {
    const clicked = await clickAll(
      page,
      [
        "text=/Xem tất cả\\s+\\d+\\s+phản hồi/i",
        "text=/View all\\s+\\d+\\s+replies/i",
        'text="Xem thêm phản hồi"',
        'text="View more replies"',
        'text="Xem phản hồi trước"',
      ],
      700,
    );

    if (clicked === 0) break;

    await page.waitForTimeout(1200);
  }
}

async function setAllCommentsMode(page) {
  const filterBtn = page
    .locator(
      'div[role="button"]:has-text("Mới nhất"), div[role="button"]:has-text("Phù hợp nhất"), div[role="button"]:has-text("Most relevant"), div[role="button"]:has-text("Newest")',
    )
    .first();

  const isVisible = await filterBtn.isVisible().catch(() => false);
  if (!isVisible) return;

  try {
    await filterBtn.scrollIntoViewIfNeeded().catch(() => {});
    await filterBtn.click({ force: true, timeout: 5000 });
    await page.waitForTimeout(700);

    const clickedAllComments = await page.evaluate(() => {
      const menuItems = Array.from(
        document.querySelectorAll('div[role="menuitem"]'),
      );

      const target = menuItems.find((node) => {
        const text = node.innerText?.replace(/\s+/g, " ").trim();
        return (
          text === "Tất cả bình luận" ||
          text === "All comments" ||
          text?.includes("Tất cả bình luận") ||
          text?.includes("All comments")
        );
      });

      if (!target) return false;
      target.click();
      return true;
    });

    if (!clickedAllComments) {
      console.log("   ⚠️ Không tìm thấy nút 'Tất cả bình luận'");
    }

    await page.waitForTimeout(1600);
  } catch (err) {
    console.log(`   ⚠️ Không đổi được chế độ comment: ${err.message}`);
  }
}

async function scrollAndLoadAllComments(page, expectedCommentCount = 0) {
  let stableRounds = 0;
  const maxSteps =
    expectedCommentCount > 0 && expectedCommentCount <= 20 ? 24 : 48;

  for (let step = 0; step < maxSteps; step++) {
    const before = await getDialogStats(page);

    if (!before.found) {
      console.log("   ⚠️ Không tìm thấy vùng comment dialog");
      break;
    }

    await page.evaluate(() => {
      const getDivChildren = (node) =>
        Array.from(node.children).filter((el) => el.tagName === "DIV");

      const findFirstDivContainingHtmlDiv = (node) => {
        const divChildren = getDivChildren(node);

        for (const child of divChildren) {
          if (child.classList.contains("html-div")) return child;
        }

        for (const child of divChildren) {
          const found = findFirstDivContainingHtmlDiv(child);
          if (found) return found;
        }

        return null;
      };

      const dialog = document.querySelector(
        'div[role="dialog"]:not([aria-label])',
      );
      if (!dialog) return;

      const firstDivContainsHtmlDiv = findFirstDivContainingHtmlDiv(dialog);
      if (!firstDivContainsHtmlDiv) return;

      const secondDivLevel1 = getDivChildren(firstDivContainsHtmlDiv)[1];
      if (!secondDivLevel1) return;

      secondDivLevel1.scrollBy(0, 2500);
      secondDivLevel1.scrollBy(0, 2500);
      secondDivLevel1.scrollTo(0, secondDivLevel1.scrollHeight);
    });

    await page.waitForTimeout(1400);

    const clickedComments = await clickAll(
      page,
      [
        'text="Xem thêm bình luận"',
        'text="View more comments"',
        'text="Xem các bình luận trước"',
      ],
      700,
    );

    const clickedReplies = await clickAll(
      page,
      [
        'text="Xem thêm phản hồi"',
        'text="View more replies"',
        'text="Xem phản hồi trước"',
      ],
      700,
    );
    await expandAllReplies(
      page,
      expectedCommentCount > 0 && expectedCommentCount <= 20 ? 8 : 12,
    );
    await page.waitForTimeout(
      clickedComments + clickedReplies > 0 ? 1200 : 700,
    );

    const after = await getDialogStats(page);

    console.log(
      `   ↳ step ${step + 1}: comments ${before.commentCount} -> ${after.commentCount}, buttons ${before.moreButtons} -> ${after.moreButtons}, height ${before.scrollHeight} -> ${after.scrollHeight}, clicked ${clickedComments + clickedReplies}`,
    );

    const noNewComments = after.commentCount <= before.commentCount;
    const noHeightGrowth = after.scrollHeight <= before.scrollHeight;
    const noButtonReduction = after.moreButtons >= before.moreButtons;
    const noClicks = clickedComments + clickedReplies === 0;

    if (noNewComments && noHeightGrowth && noButtonReduction && noClicks) {
      stableRounds += 1;
    } else {
      stableRounds = 0;
    }

    const nearExpectedCount =
      expectedCommentCount > 0 &&
      after.commentCount >= Math.max(1, expectedCommentCount - 1);

    if (nearExpectedCount && after.moreButtons === 0) {
      console.log(
        `   enough comments loaded: ${after.commentCount}/${expectedCommentCount}`,
      );
      break;
    }

    if (stableRounds >= 4) {
      console.log("   loaded all visible comments / replies");
      break;
    }
  }

  for (let i = 0; i < 3; i++) {
    await clickAll(
      page,
      [
        'text="View more comments"',
        'text="View more replies"',
        "text=/View all\s+\d+\s+replies/i",
      ],
      700,
    );

    await page.evaluate(() => {
      const getDivChildren = (node) =>
        Array.from(node.children).filter((el) => el.tagName === "DIV");

      const findFirstDivContainingHtmlDiv = (node) => {
        const divChildren = getDivChildren(node);

        for (const child of divChildren) {
          if (child.classList.contains("html-div")) return child;
        }

        for (const child of divChildren) {
          const found = findFirstDivContainingHtmlDiv(child);
          if (found) return found;
        }

        return null;
      };

      const dialog = document.querySelector(
        'div[role="dialog"]:not([aria-label])',
      );
      if (!dialog) return;

      const firstDivContainsHtmlDiv = findFirstDivContainingHtmlDiv(dialog);
      if (!firstDivContainsHtmlDiv) return;

      const secondDivLevel1 = getDivChildren(firstDivContainsHtmlDiv)[1];
      if (!secondDivLevel1) return;

      secondDivLevel1.scrollTo(0, secondDivLevel1.scrollHeight);
    });

    await page.waitForTimeout(900);
  }
}

async function getPostDate(page, groupName, postId) {
  const exactSelector = [
    `a[href*="/groups/${groupName}/posts/${postId}"]:not([href*="comment_id="]):not([href*="reply_comment_id="])`,
    `a[href*="/posts/${postId}"]:not([href*="comment_id="]):not([href*="reply_comment_id="])`,
    `a[href*="${postId}"]:not([href*="comment_id="]):not([href*="reply_comment_id="])`,
  ].join(", ");

  const directDate = await page.evaluate(
    ({ exactSelector }) => {
      const root =
        document.querySelector('div[role="dialog"]:not([aria-label])') ||
        document;
      const anchors = Array.from(root.querySelectorAll(exactSelector));

      for (const anchor of anchors) {
        const aria = (anchor.getAttribute("aria-label") || "").trim();
        const text = (anchor.innerText || "").trim();
        const timeEl = anchor.querySelector("time");

        if (timeEl) {
          const datetime = (timeEl.getAttribute("datetime") || "").trim();
          const timeText = (timeEl.textContent || "").trim();
          if (datetime) return datetime;
          if (timeText) return timeText;
        }

        if (aria) return aria;
        if (text) return text;
      }

      return "";
    },
    { exactSelector },
  );

  const parsedDirectDate = parseAbsoluteDateToISO(directDate);
  if (parsedDirectDate) return parsedDirectDate;

  const dateFromScripts = await page.evaluate((currentPostId) => {
    const scripts = Array.from(document.scripts || []);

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
        const match = regex.exec(txt);
        if (match) {
          return new Date(Number(match[1]) * 1000).toISOString();
        }
      }
    }

    return "";
  }, postId);

  return parseAbsoluteDateToISO(dateFromScripts);
}

async function getCurrentCommentCount(page) {
  const result = await page.evaluate(() => {
    const textCandidates = new Set();

    const selectors = [
      'div[role="dialog"]:not([aria-label])',
      'div[role="main"]',
      'div[role="feed"]',
      "body",
    ];

    for (const selector of selectors) {
      const root = document.querySelector(selector);
      if (!root) continue;

      const text = (root.innerText || "").replace(/\s+/g, " ").trim();
      if (text) textCandidates.add(text);

      const nodes = Array.from(root.querySelectorAll("span, div, a"));
      for (const node of nodes) {
        const content = (node.innerText || "").replace(/\s+/g, " ").trim();
        if (
          content &&
          (/bình luận/i.test(content) || /comments?/i.test(content))
        ) {
          textCandidates.add(content);
        }
      }
    }

    const patterns = [
      /(\d+)\s+bình luận/i,
      /(\d+)\s+comments?/i,
      /all comments[:\s]+(\d+)/i,
      /tất cả bình luận[:\s]+(\d+)/i,
    ];

    for (const text of textCandidates) {
      for (const pattern of patterns) {
        const match = text.match(pattern);
        if (match) {
          return Number(match[1]) || 0;
        }
      }
    }

    for (const script of Array.from(document.scripts || [])) {
      const raw = script.textContent || "";
      if (!raw) continue;

      const matches = [
        raw.match(/"comment_count":\s*(\d+)/),
        raw.match(/"total_comment_count":\s*(\d+)/),
        raw.match(/comment_count["']?\s*:\s*(\d+)/),
      ].filter(Boolean);

      if (matches.length > 0) {
        return Number(matches[0][1]) || 0;
      }
    }

    return 0;
  });

  return normalizeCount(result);
}

async function getPostMeta(page, groupName, postEntry) {
  const postId = String(postEntry?.postId || "").trim();
  const url =
    postEntry?.url ||
    `https://www.facebook.com/groups/${groupName}/posts/${postId}`;
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60000 });
  await page
    .waitForSelector(
      'div[role="article"], div[role="dialog"], div[role="main"]',
      {
        timeout: 3000,
      },
    )
    .catch(() => {});
  await page.waitForTimeout(1500);

  const [postDate, commentCount] = await Promise.all([
    getPostDate(page, groupName, postId),
    getCurrentCommentCount(page),
  ]);

  return {
    url,
    postDate: postEntry?.postDate || postDate || "",
    commentCount: normalizeCount(commentCount),
  };
}

async function extractArticleSummaries(page, url) {
  return await page.evaluate((currentUrl) => {
    const dialog = document.querySelector(
      'div[role="dialog"]:not([aria-label])',
    );
    if (!dialog) return [];

    const postIdMatch = currentUrl.match(/\/posts\/(\d+)/);
    const postId = postIdMatch ? postIdMatch[1] : "unknown";

    const articles = Array.from(dialog.querySelectorAll('div[role="article"]'));
    const articleMeta = [];

    const results = [];
    const unique = new Set();

    articles.forEach((article, index) => {
      articleMeta[index] = {
        article,
        generatedId: `${postId}_${index + 1}`,
        left: article.getBoundingClientRect().left || 0,
      };
    });

    const uniqueLefts = [
      ...new Set(articleMeta.map((item) => Math.round(item.left))),
    ].sort((a, b) => a - b);

    const levelForLeft = (left) => {
      const rounded = Math.round(left);
      const index = uniqueLefts.findIndex((x) => Math.abs(x - rounded) <= 6);
      return index >= 0 ? index : 0;
    };

    const normalizeHref = (href) => {
      try {
        return new URL(href, location.origin).toString();
      } catch {
        return href || "";
      }
    };

    const extractIdsFromHref = (href) => {
      if (!href) return { commentId: "", replyCommentId: "" };

      try {
        const url = new URL(href, location.origin);
        return {
          commentId: url.searchParams.get("comment_id") || "",
          replyCommentId: url.searchParams.get("reply_comment_id") || "",
        };
      } catch {
        return { commentId: "", replyCommentId: "" };
      }
    };

    articles.forEach((article, articleIndex) => {
      const textNodes = Array.from(
        article.querySelectorAll('div[dir="auto"]'),
      ).filter((node) => node.closest('div[role="article"]') === article);

      const txt = textNodes
        .map((node) => node.innerText)
        .join(" ")
        .replace(/\n/g, " ")
        .replace(/\s+/g, " ")
        .replace(/"/g, '""')
        .trim();

      const meta = articleMeta[articleIndex];
      const id = meta?.generatedId || "";
      const currentLevel = levelForLeft(meta?.left || 0);

      let replyToId = "";
      for (let i = articleIndex - 1; i >= 0; i--) {
        const candidateMeta = articleMeta[i];
        const candidateLevel = levelForLeft(candidateMeta?.left || 0);

        if (candidateLevel < currentLevel) {
          replyToId = candidateMeta?.generatedId || "";
          break;
        }
      }

      const anchors = Array.from(
        article.querySelectorAll(
          [
            'a[href*="comment_id="]',
            'a[href*="reply_comment_id="]',
            'a[role="link"][href*="/posts/"]',
            "abbr",
            "time",
            "a[aria-label]",
            "span[aria-label]",
          ].join(","),
        ),
      ).filter((node) => node.closest('div[role="article"]') === article);

      let realCommentId = "";
      let realReplyCommentId = "";
      const timestampHints = [];

      anchors.forEach((node) => {
        const href = normalizeHref(node.getAttribute("href") || "");
        const inner = (node.innerText || "").replace(/\s+/g, " ").trim();
        const aria = (node.getAttribute("aria-label") || "")
          .replace(/\s+/g, " ")
          .trim();
        const title = (node.getAttribute("title") || "")
          .replace(/\s+/g, " ")
          .trim();
        const datetime = (node.getAttribute("datetime") || "")
          .replace(/\s+/g, " ")
          .trim();
        const ids = extractIdsFromHref(href);

        if (!realCommentId && ids.commentId) realCommentId = ids.commentId;
        if (!realReplyCommentId && ids.replyCommentId)
          realReplyCommentId = ids.replyCommentId;

        [datetime, title, aria, inner].forEach((value) => {
          if (value) timestampHints.push(value);
        });
      });

      if (realReplyCommentId && !replyToId) {
        replyToId = realCommentId || "";
      }

      const uniqueKey = `${id}|${replyToId}|${txt}`;

      if (txt.length > 1 && txt.length < 1500 && !unique.has(uniqueKey)) {
        unique.add(uniqueKey);
        results.push({
          articleIndex,
          generatedId: id,
          commentId: realReplyCommentId || realCommentId || id,
          replyToId,
          replyCommentId: realReplyCommentId,
          postUrl: currentUrl,
          text: txt,
          left: meta?.left || 0,
          level: currentLevel,
          timestampHints: [...new Set(timestampHints)].slice(0, 8),
        });
      }
    });

    return results;
  }, url);
}

async function extractArticleDate(page, articleIndex) {
  const dialog = page.locator('div[role="dialog"]:not([aria-label])').first();
  const article = dialog.locator('div[role="article"]').nth(articleIndex);

  const candidates = article.locator(
    [
      "time[datetime]",
      'a[href*="comment_id="]',
      'a[href*="reply_comment_id="]',
      'a[role="link"][href*="/posts/"]',
      "a[aria-label]",
      "span[aria-label]",
      "abbr",
      "time",
    ].join(", "),
  );

  const count = await candidates.count();
  const debugCandidates = [];

  for (let j = 0; j < count; j++) {
    const el = candidates.nth(j);

    const inner = ((await el.innerText().catch(() => "")) || "")
      .replace(/\s+/g, " ")
      .trim();
    const aria = ((await el.getAttribute("aria-label").catch(() => "")) || "")
      .replace(/\s+/g, " ")
      .trim();
    const title = ((await el.getAttribute("title").catch(() => "")) || "")
      .replace(/\s+/g, " ")
      .trim();
    const datetime = ((await el.getAttribute("datetime").catch(() => "")) || "")
      .replace(/\s+/g, " ")
      .trim();

    const directValues = [datetime, title, aria, inner].filter(Boolean);
    debugCandidates.push(...directValues);

    for (const raw of directValues) {
      const parsed = parseAbsoluteDateToFormatted(raw);
      if (parsed) {
        return {
          date: parsed,
          source: "direct",
          raw,
          debugCandidates: [...new Set(debugCandidates)].slice(0, 10),
        };
      }
    }

    const combined = directValues.join(" ").trim();
    if (
      !combined ||
      (!looksLikeAbsoluteDate(combined) && !isLikelyRelativeTime(combined))
    ) {
      continue;
    }

    try {
      await el.scrollIntoViewIfNeeded().catch(() => {});
      await el.hover({ force: true, timeout: 2500 });
      await page.waitForTimeout(900);
    } catch {}

    const tooltip = await page.evaluate(() => {
      const nodes = Array.from(document.querySelectorAll('[role="tooltip"]'));

      const texts = nodes
        .map((n) =>
          [
            n.getAttribute("aria-label") || "",
            n.getAttribute("title") || "",
            n.innerText || "",
            n.textContent || "",
          ]
            .join(" ")
            .replace(/\s+/g, " ")
            .trim(),
        )
        .filter(Boolean);

      const absoluteMatch = texts.find(
        (t) =>
          /\d{4}/.test(t) ||
          /\d{1,2}\s+tháng\s+\d{1,2}/i.test(t) ||
          /\b(january|february|march|april|may|june|july|august|september|october|november|december)\b/i.test(
            t,
          ),
      );

      return absoluteMatch || texts[0] || "";
    });

    if (tooltip) debugCandidates.push(tooltip);

    const parsedTooltip = parseAbsoluteDateToFormatted(tooltip);
    if (parsedTooltip) {
      return {
        date: parsedTooltip,
        source: "tooltip",
        raw: tooltip,
        debugCandidates: [...new Set(debugCandidates)].slice(0, 10),
      };
    }
  }

  return {
    date: "",
    source: "",
    raw: "",
    debugCandidates: [...new Set(debugCandidates)].slice(0, 10),
  };
}

async function extractCommentDateFromScripts(page, commentId) {
  const normalizedCommentId = String(commentId || "").trim();
  if (!/^\d+$/.test(normalizedCommentId)) {
    return {
      date: "",
      source: "",
      raw: "",
      debugCandidates: [],
    };
  }

  const scriptDate = await page.evaluate((targetCommentId) => {
    const regexes = [
      /"creation_time":\s*"?(\d{10,13})"?/g,
      /"publish_time":\s*"?(\d{10,13})"?/g,
      /"story_creation_time":\s*"?(\d{10,13})"?/g,
      /"timestamp":\s*"?(\d{10,13})"?/g,
    ];
    const scripts = Array.from(document.scripts || []);
    const normalizeTimestamp = (raw) => {
      const numeric = String(raw || "").replace(/[^\d]/g, "");
      if (!numeric) return null;
      const value = Number(numeric);
      if (!Number.isFinite(value) || value <= 0) return null;
      if (numeric.length === 13) return Math.floor(value / 1000);
      if (numeric.length === 10) return value;
      return null;
    };
    const isReasonableUnixSeconds = (value) =>
      Number.isFinite(value) &&
      value > 1000000000 &&
      value < 9999999999;

    for (const script of scripts) {
      const text = script.textContent || "";
      if (!text || !text.includes(targetCommentId)) continue;

      const windows = [];
      let searchFrom = 0;
      while (searchFrom < text.length) {
        const hitIndex = text.indexOf(targetCommentId, searchFrom);
        if (hitIndex < 0) break;
        const start = Math.max(0, hitIndex - 6000);
        const end = Math.min(text.length, hitIndex + 6000);
        windows.push(text.slice(start, end));
        searchFrom = hitIndex + targetCommentId.length;
        if (windows.length >= 3) break;
      }

      for (const windowText of windows) {
        const proximityPatterns = [
          new RegExp(
            `${targetCommentId}.{0,600}?"(?:creation_time|publish_time|story_creation_time|timestamp)":\\s*"?([0-9]{10,13})"?`,
            "g",
          ),
          new RegExp(
            `"(?:creation_time|publish_time|story_creation_time|timestamp)":\\s*"?([0-9]{10,13})"?[^]{0,600}?${targetCommentId}`,
            "g",
          ),
        ];

        for (const pattern of proximityPatterns) {
          pattern.lastIndex = 0;
          const match = pattern.exec(windowText);
          if (!match) continue;

          const unixSeconds = normalizeTimestamp(match[1]);
          if (!isReasonableUnixSeconds(unixSeconds)) continue;
          return new Date(unixSeconds * 1000).toISOString();
        }

        for (const regex of regexes) {
          regex.lastIndex = 0;
          let match;
          while ((match = regex.exec(windowText)) !== null) {
            const unixSeconds = normalizeTimestamp(match[1]);
            if (!isReasonableUnixSeconds(unixSeconds)) continue;
            return new Date(unixSeconds * 1000).toISOString();
          }
        }
      }
    }

    return "";
  }, normalizedCommentId);

  const parsed = parseAbsoluteDateToFormatted(scriptDate);
  if (!parsed) {
    return {
      date: "",
      source: "",
      raw: "",
      debugCandidates: scriptDate ? [scriptDate] : [],
    };
  }

  return {
    date: parsed,
    source: "script_timestamp",
    raw: scriptDate,
    debugCandidates: scriptDate ? [scriptDate] : [],
  };
}

async function collectCommentsFromPost(
  page,
  groupName,
  postId,
  postUrl,
  expectedCommentCount = 0,
) {
  const url =
    postUrl || `https://www.facebook.com/groups/${groupName}/posts/${postId}`;
  console.log(`--- Đang xử lý: ${url}`);
  const crawlStartedAt = new Date();

  try {
    await setAllCommentsMode(page);
    await scrollAndLoadAllComments(page, expectedCommentCount);

    const articles = await extractArticleSummaries(page, url);
    const generatedToFinalId = new Map(
      articles.map((article) => [article.generatedId, article.commentId]),
    );
    const rows = [];

    for (const article of articles) {
      let dateInfo = await extractArticleDate(page, article.articleIndex);
      if (!dateInfo.date && Array.isArray(article.timestampHints)) {
        for (const hint of article.timestampHints) {
          const parsed = parseAbsoluteDateToFormatted(hint);
          if (!parsed) continue;

          dateInfo = {
            date: parsed,
            source: "timestamp_hint",
            raw: hint,
            debugCandidates: [
              ...new Set([
                ...(dateInfo.debugCandidates || []),
                ...article.timestampHints,
              ]),
            ].slice(0, 10),
          };
          break;
        }
      }

      if (!dateInfo.date && Array.isArray(article.timestampHints)) {
        for (const hint of article.timestampHints) {
          if (!isLikelyRelativeTime(hint)) continue;

          const parsed = parseRelativeDateToFormatted(hint, crawlStartedAt);
          if (!parsed) continue;

          dateInfo = {
            date: parsed,
            source: "relative_hint",
            raw: hint,
            debugCandidates: [
              ...new Set([
                ...(dateInfo.debugCandidates || []),
                ...article.timestampHints,
              ]),
            ].slice(0, 10),
          };
          break;
        }
      }

      if (!dateInfo.date) {
        const scriptDateInfo = await extractCommentDateFromScripts(
          page,
          article.commentId,
        );
        if (scriptDateInfo.date) {
          dateInfo = {
            date: scriptDateInfo.date,
            source: scriptDateInfo.source,
            raw: scriptDateInfo.raw,
            debugCandidates: [
              ...new Set([
                ...(dateInfo.debugCandidates || []),
                ...(scriptDateInfo.debugCandidates || []),
                ...(article.timestampHints || []),
              ]),
            ].slice(0, 10),
          };
        }
      }

      const resolvedReplyToId =
        generatedToFinalId.get(article.replyToId) || article.replyToId || "";

      if (!dateInfo.date) {
        console.log(
          `   ⚠️ Empty date | article=${article.articleIndex + 1} | comment_id=${article.commentId} | reply_to=${resolvedReplyToId || "-"} | level=${article.level} | hints=${[...new Set([...(article.timestampHints || []), ...(dateInfo.debugCandidates || [])])].slice(0, 6).join(" || ")}`,
        );
      }

      rows.push({
        date: dateInfo.date,
        commentId: article.commentId,
        replyToId: resolvedReplyToId,
        postUrl: article.postUrl,
        text: article.text,
      });
    }

    console.log(`   ✅ ${rows.length} dòng`);
    return rows;
  } catch (err) {
    console.log(`   ⚠️ Lỗi: ${err.message}`);
    return [];
  }
}

(async () => {
  const browser = await chromium.launch({ headless: false });

  const context = await browser.newContext({
    storageState: "storageState.json",
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
  });
  try {
    for (const groupName of configuredGroupNames) {
      if (GROUP_ONLY && groupName !== GROUP_ONLY) continue;

      console.log(`\n==============================`);
      console.log(`START GROUP: ${groupName}`);
      console.log(`==============================`);

      ensureGroupDir(groupName);
      ensurePerPostCommentsDir(groupName);

      const links = loadLinksForGroup(groupName).filter((entry) => {
        if (!POST_IDS_ONLY.size) return true;
        return POST_IDS_ONLY.has(String(entry?.postId || "").trim());
      });
      if (!links.length) {
        console.log(`Skip group ${groupName}: no post links`);
        continue;
      }

      const state = loadPostState(groupName);
      const knownPosts = loadKnownPosts(groupName);
      let crawledPosts = 0;
      let skippedPosts = 0;
      let retryCrawledPosts = 0;
      const processTargets = async (targets, passLabel = "initial") => {
        const workerCount = Math.min(
          COMMENT_CONCURRENCY,
          Math.max(1, targets.length),
        );
        const pages = [];
        let cursor = 0;
        const failedPostIds = [];

        for (let i = 0; i < workerCount; i++) {
          const page = await context.newPage();
          await page.route("**/*", (route) => {
            if (
              ["image", "media", "font"].includes(
                route.request().resourceType(),
              )
            )
              return route.abort();
            route.continue();
          });
          pages.push(page);
        }

        try {
          await Promise.all(
            pages.map((page) =>
              (async () => {
                while (cursor < targets.length) {
                  const i = cursor++;
                  const postEntry = targets[i];
                  const postId = String(postEntry?.postId || "").trim();
                  if (!postId) continue;

                  console.log(
                    `--- [${i + 1}/${targets.length}] pass=${passLabel} Group=${groupName} Post=${postId}`,
                  );

                  try {
                    const meta = await getPostMeta(page, groupName, postEntry);
                    const archiveStatus = getCommentArchiveStatus(
                      groupName,
                      postId,
                    );
                    const previousState = state?.[postId];
                    const archiveIncomplete = isCommentArchiveIncomplete(
                      archiveStatus,
                      meta,
                      previousState,
                    );
                    const incrementalDecision = getIncrementalDecision(
                      postId,
                      meta.commentCount,
                      knownPosts,
                      meta.postDate,
                    );
                    const shouldRun =
                      archiveIncomplete || incrementalDecision.shouldCrawl;
                    const reason = archiveIncomplete
                      ? `archive_${archiveStatus.reason}_rows_${archiveStatus.rowCount || 0}`
                      : incrementalDecision.reason;

                    console.log(
                      `   meta | post_date=${meta.postDate || "N/A"} | current_comment_count=${meta.commentCount} | archive=${archiveStatus.reason}:${archiveStatus.rowCount || 0} | decision=${shouldRun ? "crawl" : "skip"} | reason=${reason}`,
                    );

                    if (!shouldRun) {
                      skippedPosts += 1;
                      updateStateAfterScan(state, postId, meta, false);
                      updateKnownPostsAfterScan(
                        groupName,
                        knownPosts,
                        postId,
                        meta,
                        false,
                      );
                      await page.waitForTimeout(1500);
                      continue;
                    }

                    const comments = await collectCommentsFromPost(
                      page,
                      groupName,
                      postId,
                      meta.url,
                      meta.commentCount,
                    );
                    const perPostPath = savePostComments(
                      groupName,
                      postId,
                      comments,
                    );
                    const archiveComplete = isArchiveRowCountAcceptable(
                      comments.length,
                      Math.max(meta.commentCount, comments.length),
                    );
                    updateStateAfterScan(
                      state,
                      postId,
                      meta,
                      true,
                      comments.length,
                      archiveComplete,
                    );
                    updateKnownPostsAfterScan(
                      groupName,
                      knownPosts,
                      postId,
                      meta,
                      true,
                    );
                    if (passLabel === "initial") {
                      crawledPosts += 1;
                    } else {
                      retryCrawledPosts += 1;
                    }

                    console.log(
                      `   saved per-post comments: ${perPostPath} | rows=${comments.length} | archive_complete=${archiveComplete ? "yes" : "no"}`,
                    );
                  } catch (error) {
                    failedPostIds.push(postId);
                    console.log(
                      `   error processing post ${postId}: ${error.message}`,
                    );
                  }

                  await page.waitForTimeout(2000);
                }
              })(),
            ),
          );
        } finally {
          await Promise.all(pages.map((page) => page.close().catch(() => {})));
        }

        return failedPostIds;
      };

      const initialArchiveMissing = getRetryCommentTargets(
        groupName,
        links,
        state,
        [],
      );
      console.log(
        `${groupName}: total_posts=${links.length} archive_missing_or_invalid=${initialArchiveMissing.length}`,
      );

      let failedPostIds = await processTargets(links, "initial");

      for (let retryPass = 1; retryPass <= COMMENT_RETRY_PASSES; retryPass++) {
        const retryTargets = getRetryCommentTargets(
          groupName,
          links,
          state,
          failedPostIds,
        );
        if (!retryTargets.length) break;

        console.log(
          `retry pass ${retryPass}/${COMMENT_RETRY_PASSES} for ${groupName}: targets=${retryTargets.length}`,
        );
        failedPostIds = await processTargets(
          retryTargets,
          `retry-${retryPass}`,
        );
      }

      savePostState(groupName, state);
      pruneExpiredKnownPosts(knownPosts);
      saveKnownPosts(groupName, knownPosts);

      const mergedPath = mergeGroupComments(groupName);
      console.log(`Merged group comments: ${mergedPath}`);
      const finalMissing = getRetryCommentTargets(groupName, links, state, []);
      console.log(
        `Summary ${groupName}: crawled=${crawledPosts}, retry_crawled=${retryCrawledPosts}, skipped=${skippedPosts}, missing_after_retry=${finalMissing.length}`,
      );
    }
  } finally {
    await browser.close();
  }
})();

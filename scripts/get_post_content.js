const { chromium } = require("playwright");
const fs = require("fs");
const path = require("path");
const { groupNames: configuredGroupNames } = require("./config/groups");
const { csvEscape: sharedCsvEscape } = require("./lib/csv");
const {
  isValidAbsoluteDate,
  parseAbsoluteDateToISO,
} = require("./lib/date_utils");
const {
  ensureGroupDir,
  ensurePerPostContentDir,
  getPerPostContentDir,
  loadLinksForGroup: sharedLoadLinksForGroup,
} = require("./lib/post_state");

const CONTENT_CONCURRENCY = 6;
const CONTENT_RETRY_PASSES = 2;

function formatVNDate(dateValue) {
  if (!dateValue || dateValue === "N/A" || dateValue === "LỖI") return dateValue;

  const d = dateValue instanceof Date ? dateValue : new Date(dateValue);
  if (isNaN(d.getTime())) return dateValue;

  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Ho_Chi_Minh",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(d);

  const map = Object.fromEntries(
    parts.filter((part) => part.type !== "literal").map((part) => [part.type, part.value]),
  );

  return `${map.hour}:${map.minute}:${map.second} ${map.day}/${map.month}/${map.year}`;
}

function savePostsToCSV(groupName, data) {
  const outputDir = path.join("data", groupName);
  const outputPath = path.join(outputDir, "full_content.csv");

  ensureGroupDir(groupName);

  const header = "\ufeffPostID,URL,Date,Content\n";
  const rows = data
    .map((p) =>
      [
        sharedCsvEscape(p.postId),
        sharedCsvEscape(p.url),
        sharedCsvEscape(formatVNDate(p.date)),
        sharedCsvEscape(p.content),
      ].join(",")
    )
    .join("\n");

  fs.writeFileSync(outputPath, header + rows, "utf8");
  return outputPath;
}

function getPerPostContentPath(groupName, postId) {
  return path.join(getPerPostContentDir(groupName), `${postId}.json`);
}

function readArchivedPostContent(groupName, postId) {
  const filePath = getPerPostContentPath(groupName, postId);
  if (!fs.existsSync(filePath)) return null;

  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch (error) {
    console.log(`⚠️ Không đọc được archive post ${postId} của group ${groupName}: ${error.message}`);
    return null;
  }
}

function hasUsableContent(archivedPost) {
  if (!archivedPost || typeof archivedPost !== "object") return false;

  const postDate = String(archivedPost.postDate || archivedPost.date || "").trim();

  if (String(archivedPost.content || "").trim() === "LỖI") return false;
  if (!postDate || postDate === "LỖI" || postDate === "N/A") return false;

  return true;
}

function getMissingContentLinks(groupName, links) {
  const missing = [];

  for (const postEntry of links) {
    const postId = String(postEntry?.postId || "").trim();
    if (!postId) continue;

    const archived = readArchivedPostContent(groupName, postId);
    if (!hasUsableContent(archived)) {
      missing.push(postEntry);
    }
  }

  return missing;
}

function savePostContentArchive(groupName, post) {
  ensureGroupDir(groupName);
  ensurePerPostContentDir(groupName);

  const outputPath = getPerPostContentPath(groupName, post.postId);
  const payload = {
    postId: post.postId,
    url: post.url,
    postDate: post.date,
    content: post.content,
    lastChecked: new Date().toISOString(),
  };

  fs.writeFileSync(outputPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  return outputPath;
}

function loadArchivedPostContents(groupName) {
  ensureGroupDir(groupName);
  ensurePerPostContentDir(groupName);

  const dir = getPerPostContentDir(groupName);
  const files = fs
    .readdirSync(dir)
    .filter((file) => file.endsWith(".json"))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

  const posts = [];

  for (const file of files) {
    const filePath = path.join(dir, file);
    try {
      const raw = fs.readFileSync(filePath, "utf8");
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object") continue;
      if (!parsed.postId || !parsed.url) continue;

      posts.push({
        postId: parsed.postId,
        url: parsed.url,
        date: parsed.postDate || "",
        content: parsed.content || "",
      });
    } catch (error) {
      console.log(`⚠️ Không đọc được archive post content ${filePath}: ${error.message}`);
    }
  }

  return posts;
}

async function getPostDate(page, groupName, postId) {
  const exactSelector = [
    `a[href*="/groups/${groupName}/posts/${postId}"]:not([href*="comment_id="]):not([href*="reply_comment_id="])`,
    `a[href*="/posts/${postId}"]:not([href*="comment_id="]):not([href*="reply_comment_id="])`,
    `a[href*="${postId}"]:not([href*="comment_id="]):not([href*="reply_comment_id="])`,
  ].join(", ");

  const directDate = await page.evaluate(({ exactSelector }) => {
    const root =
      document.querySelector('div[role="dialog"]:not([aria-label])') || document;

    const normalizeHref = (href) => {
      try {
        return new URL(href, location.origin).toString();
      } catch {
        return href || "";
      }
    };

    const anchors = Array.from(root.querySelectorAll(exactSelector));

    for (const a of anchors) {
      const href = normalizeHref(a.getAttribute("href") || "");
      const aria = (a.getAttribute("aria-label") || "").trim();
      const text = (a.innerText || "").trim();

      const timeEl = a.querySelector("time");
      if (timeEl) {
        const datetime = (timeEl.getAttribute("datetime") || "").trim();
        const timeText = (timeEl.textContent || "").trim();

        if (datetime) {
          return {
            source: "time-datetime",
            value: datetime,
            href,
            text: timeText || text,
            aria,
          };
        }

        if (timeText) {
          return {
            source: "time-text",
            value: timeText,
            href,
            text: timeText,
            aria,
          };
        }
      }

      if (aria) {
        return {
          source: "aria-label",
          value: aria,
          href,
          text,
          aria,
        };
      }

      if (text) {
        return {
          source: "anchor-text",
          value: text,
          href,
          text,
          aria,
        };
      }
    }

    return null;
  }, { exactSelector });

  if (directDate?.value && isValidAbsoluteDate(directDate.value)) {
    const parsed = parseAbsoluteDateToISO(directDate.value);
    if (parsed) return parsed;
  }

  const dateFromScripts = await page.evaluate((postId) => {
    const scripts = Array.from(document.scripts || []);
    const candidates = [];

    for (const s of scripts) {
      const txt = s.textContent || "";
      if (!txt || !txt.includes(postId)) continue;

      const regexes = [
        /"creation_time":(\d{10})/g,
        /"publish_time":(\d{10})/g,
        /"story_creation_time":(\d{10})/g,
        /"timestamp":(\d{10})/g,
      ];

      for (const rgx of regexes) {
        let m;
        while ((m = rgx.exec(txt)) !== null) {
          candidates.push(Number(m[1]));
        }
      }
    }

    if (!candidates.length) return null;

    const ts = candidates.find((x) => x > 1000000000 && x < 9999999999);
    if (!ts) return null;

    return new Date(ts * 1000).toISOString();
  }, postId);

  if (dateFromScripts) {
    return dateFromScripts;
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
      const parsedTooltip = parseAbsoluteDateToISO(tooltipText);
      if (parsedTooltip) return parsedTooltip;

      const aria = (await candidate.getAttribute("aria-label").catch(() => "")) || "";
      const parsedAria = parseAbsoluteDateToISO(aria);
      if (parsedAria) return parsedAria;

      const text = (await candidate.innerText().catch(() => "")).trim();
      const parsedText = parseAbsoluteDateToISO(text);
      if (parsedText) return parsedText;
    } catch {}
  }

  return "N/A";
}

async function getPostContent(page) {
  return await page.evaluate(() => {
    const root =
      document.querySelector('div[role="dialog"]:not([aria-label])') || document;

    let node = root.querySelector('[data-ad-rendering-role="story_message"]');

    if (!node) {
      const articles = Array.from(root.querySelectorAll('div[role="article"]'));
      for (const article of articles) {
        const text = (article.innerText || "").trim();
        if (
          text.length > 50 &&
          !/Viết bình luận|Write a comment|Bình luận|Comment/i.test(text)
        ) {
          node = article;
          break;
        }
      }
    }

    if (!node) return "";

    return (node.innerText || "")
      .replace(/\n+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  });
}

async function setupFastPage(page) {
  await page.route("**/*", (route) => {
    if (["image", "media", "font"].includes(route.request().resourceType())) return route.abort();
    route.continue();
  });
}

async function crawlPost(page, groupName, postEntry, index, total) {
  const postId = String(postEntry?.postId || "").trim();
  if (!postId) return null;

  const url = postEntry?.url || `https://www.facebook.com/groups/${groupName}/posts/${postId}`;
  console.log(`--- [${index + 1}/${total}] ${url}`);

  try {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60000 });
    await page
      .waitForSelector('div[role="article"], div[role="dialog"], div[role="main"], [data-ad-rendering-role="story_message"]', {
        timeout: 3000,
      })
      .catch(() => {});
    await page.waitForTimeout(1200);

    const postContent = await getPostContent(page);
    const detectedPostDate = await getPostDate(page, groupName, postId);
    const fallbackPostDate = String(postEntry?.postDate || "").trim();
    const postDate =
      detectedPostDate &&
      detectedPostDate !== "N/A" &&
      detectedPostDate !== "LỖI"
        ? detectedPostDate
        : fallbackPostDate || detectedPostDate || "";

    const result = {
      postId,
      url,
      date: postDate,
      content: postContent,
    };

    savePostContentArchive(groupName, result);

    console.log(`   OK Date: ${formatVNDate(postDate)}`);
    console.log(`   OK Content length: ${postContent.length}`);
    return result;
  } catch (err) {
    console.log(`   ERROR: ${err.message}`);
    return {
      postId,
      url,
      date: "LỖI",
      content: "LỖI",
    };
  } finally {
    await page.waitForTimeout(1200);
  }
}

async function crawlGroup(context, groupName, links) {

  if (!links || links.length === 0) {
    console.log(`❌ Group ${groupName} chưa có postId!`);
    return [];
  }

  console.log(`\n==============================`);
  console.log(`🚀 Đang quét group: ${groupName}`);
  console.log(`📌 Tổng số bài: ${links.length}`);
  console.log(`==============================`);

  const workerCount = Math.min(CONTENT_CONCURRENCY, Math.max(1, links.length));
  const pages = [];
  for (let i = 0; i < workerCount; i++) {
    const workerPage = await context.newPage();
    await setupFastPage(workerPage);
    pages.push(workerPage);
  }

  const results = [];
  let cursor = 0;

  try {
    await Promise.all(
      pages.map((workerPage) =>
        (async () => {
          while (cursor < links.length) {
            const currentIndex = cursor++;
            const result = await crawlPost(
              workerPage,
              groupName,
              links[currentIndex],
              currentIndex,
              links.length,
            );
            if (result) results.push(result);
          }
        })(),
      ),
    );
  } finally {
    await Promise.all(pages.map((workerPage) => workerPage.close().catch(() => {})));
  }

  return results;
}

async function crawlGroupWithRecovery(context, groupName, allLinks) {
  const initialMissing = getMissingContentLinks(groupName, allLinks);
  const alreadyArchivedCount = Math.max(0, allLinks.length - initialMissing.length);

  console.log(`\n${groupName}: total_posts=${allLinks.length} archived_ok=${alreadyArchivedCount} missing_or_invalid=${initialMissing.length}`);

  if (initialMissing.length > 0) {
    await crawlGroup(context, groupName, initialMissing);
  } else {
    console.log(`skip crawl for ${groupName}: all posts already have archived content`);
  }

  for (let retryPass = 1; retryPass <= CONTENT_RETRY_PASSES; retryPass++) {
    const retryTargets = getMissingContentLinks(groupName, allLinks);
    if (retryTargets.length === 0) break;

    console.log(`retry pass ${retryPass}/${CONTENT_RETRY_PASSES} for ${groupName}: missing_or_invalid=${retryTargets.length}`);
    await crawlGroup(context, groupName, retryTargets);
  }

  return {
    archivedPosts: loadArchivedPostContents(groupName),
    finalMissing: getMissingContentLinks(groupName, allLinks),
  };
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
      const links = sharedLoadLinksForGroup(groupName);
      const { archivedPosts: allPostsData, finalMissing } = await crawlGroupWithRecovery(
        context,
        groupName,
        links,
      );

      if (allPostsData.length > 0) {
        const outputPath = savePostsToCSV(groupName, allPostsData);
        const usableArchivedCount = allPostsData.filter((post) =>
          hasUsableContent({ postDate: post.date, content: post.content }),
        ).length;
        console.log(`summary ${groupName}: archived=${usableArchivedCount}/${links.length} missing_after_retry=${finalMissing.length}`);
        console.log(`\n🎉 XONG group ${groupName}! File: ${outputPath}`);
      } else {
        console.log(`😭 Group ${groupName} không có data.`);
      }

      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
  } catch (err) {
    console.log(`❌ Lỗi tổng: ${err.message}`);
  } finally {
    await browser.close();
  }
})();

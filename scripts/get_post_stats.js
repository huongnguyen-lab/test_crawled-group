const { chromium } = require("playwright");
const fs = require("fs");
const path = require("path");

const { groupNames } = require("./config/groups");
const { csvEscape } = require("./lib/csv");
const { ensureGroupDir, loadLinksForGroup } = require("./lib/post_state");

async function extractStats(page, originalUrl) {
  return await page.evaluate((postUrl) => {
    const bodyText = (document.body?.innerText || "").replace(/\s+/g, " ").trim();

    const getCount = (patterns) => {
      for (const pattern of patterns) {
        const regex = new RegExp(`(\\d+)\\s*${pattern}`, "i");
        const match = bodyText.match(regex);
        if (match) return match[1];
      }
      return "0";
    };

    return {
      url: postUrl,
      likes: getCount(["lượt thích", "người thích", "likes?", "others"]),
      comments: getCount(["bình luận", "comments?"]),
      shares: getCount(["chia sẻ", "shares?"]),
    };
  }, originalUrl);
}

(async () => {
  const browser = await chromium.launch({ headless: false });

  const context = await browser.newContext({
    storageState: "storageState.json",
    viewport: { width: 390, height: 844 },
    userAgent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 14_7_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/14.1.2 Mobile/15E148 Safari/604.1",
  });

  const page = await context.newPage();

  try {
    for (const groupName of groupNames) {
      const links = loadLinksForGroup(groupName).map(
        (entry) => entry.url || `https://www.facebook.com/groups/${groupName}/posts/${entry.postId}`,
      );

      if (!links.length) {
        console.log(`Skip stats for ${groupName}: no post links`);
        continue;
      }

      console.log(`--- Stats group ${groupName}: ${links.length} posts ---`);
      const statsResults = [];

      for (let i = 0; i < links.length; i++) {
        const url = links[i];
        const mobileUrl = url.replace("www.facebook.com", "m.facebook.com");
        console.log(`--- [${i + 1}/${links.length}] ${mobileUrl}`);

        try {
          await page.goto(mobileUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
          await page.waitForTimeout(4000);

          const stats = await extractStats(page, url);
          statsResults.push(stats);
          console.log(`   likes=${stats.likes} comments=${stats.comments} shares=${stats.shares}`);
        } catch (error) {
          console.log(`   error: ${error.message}`);
        }

        await page.waitForTimeout(2000);
      }

      ensureGroupDir(groupName);
      const outputPath = path.resolve(__dirname, `../data/${groupName}/post_stats.csv`);
      const header = "\ufeffURL,Likes,Comments,Shares\n";
      const rows = statsResults
        .map((row) => [csvEscape(row.url), csvEscape(row.likes), csvEscape(row.comments), csvEscape(row.shares)].join(","))
        .join("\n");

      fs.writeFileSync(outputPath, header + rows, "utf8");
      console.log(`Saved stats: ${outputPath}`);
    }
  } finally {
    await browser.close();
  }
})();
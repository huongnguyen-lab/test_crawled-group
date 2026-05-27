/**
 * scan-group.js
 *
 * Per-group pipeline orchestrator. Ties together all phases:
 *   1. Load archived data from previous runs
 *   2. Scroll the feed to discover candidate posts
 *   3. Verify each candidate's date and title
 *   4. Sort, deduplicate, and save results to disk
 */

const fs = require("fs");
const path = require("path");

const { extractGroupName, groupConfig } = require("../../config/groups");
const { CANDIDATE_POST_LIMIT } = require("./constants");
const { loadExistingPostLinks, saveJsModule } = require("../../lib/file-io");
const { isWithin30Days } = require("../../lib/date-helpers");
const {
  loadArchivedRecentPosts,
  saveKnownPostsFromDiscovery,
} = require("./archive");
const { collectCandidatePosts } = require("./feed-scanner");
const { verifyCandidatePosts } = require("./post-verifier");

/**
 * Full pipeline for a single group:
 *   1. Load archived data from previous runs
 *   2. Scroll the feed to discover candidate posts
 *   3. Verify each candidate's date and title
 *   4. Sort, deduplicate, and save results
 *
 * @param {BrowserContext} context - Playwright browser context (has login cookies)
 * @param {Page} page              - Playwright page for feed scanning
 * @param {string} groupUrl        - Full Facebook group URL
 */
async function scanGroup(context, page, groupUrl) {
  const groupName = extractGroupName(groupUrl) || "unknown_group";
  const candidatePostLimit =
    groupConfig[groupName]?.candidatePostLimit ?? CANDIDATE_POST_LIMIT;
  // Load all previously known posts from disk (used as fallback data)
  const archivedRecentPosts = loadArchivedRecentPosts(groupName);
  // Phase 1: Scroll the feed and collect candidate post stubs
  const candidatePosts = await collectCandidatePosts(
    page,
    groupUrl,
    archivedRecentPosts,
    candidatePostLimit,
  );

  console.log(
    `Discovered ${candidatePosts.length} candidate posts from feed scanning for ${groupName}`,
  );
  console.log(candidatePosts);

  // Phase 1.5: Verify each discovered candidate to extract dates and clean titles
  const { candidateArchive, recentPosts } = await verifyCandidatePosts(
    context,
    groupName,
    candidatePosts,
    archivedRecentPosts,
  );

  console.log(
    `Verified ${candidateArchive.length} candidate posts for ${groupName}`,
  );

  // Phase 2: Save the posts to files
  console.log(`Crawling finished. Saving results for ${groupName}...`);
  const groupFolder = path.join("data", groupName);
  if (!fs.existsSync(groupFolder)) {
    fs.mkdirSync(groupFolder, { recursive: true });
  }

  // Safety: if we found 0 posts but had existing data, don't overwrite with empty
  const existingPosts = loadExistingPostLinks(groupName);
  if (candidatePosts.length === 0 && existingPosts.length > 0) {
    console.log(
      `   warning: extracted 0 posts for ${groupName}, keeping existing archive with ${existingPosts.length} posts`,
    );
    return;
  }

  // Save the candidate posts with verified dates
  saveJsModule(path.join(groupFolder, "post_candidates.js"), candidateArchive);

  // Save the current set of recent post links (last month window)
  const postLinks = recentPosts
    .filter(({ postDate }) => isWithin30Days(postDate))
    .map(({ postId, url, postDate }) => ({
      postId,
      url,
      postDate,
    }));
  saveJsModule(path.join(groupFolder, "post_links.js"), postLinks);

  saveKnownPostsFromDiscovery(groupName, recentPosts);

  // Log summary
  console.log(
    `Saved ${candidateArchive.length} posts to data/${groupName}/post_candidates.js`,
  );
  console.log(
    `Saved ${postLinks.length} posts to data/${groupName}/post_links.js`,
  );
  candidatePosts.slice(0, 10).forEach((entry, index) => {
    console.log(`   [${index + 1}] ${entry.postId} | ${entry.postTitle}`);
  });
}

module.exports = {
  scanGroup,
};

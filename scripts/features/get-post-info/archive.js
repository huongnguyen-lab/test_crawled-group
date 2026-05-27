/**
 * archive.js
 *
 * Handles loading, merging, and saving archived post data.
 * Combines data from multiple sources (known_posts.json, post_links.js,
 * post_state.json, and individual post files) into a unified recent posts map.
 */

const fs = require("fs");
const path = require("path");

const { parsePostDate } = require("../../lib/should_crawl");
const { isWithin30Days } = require("../../lib/date-helpers");
const {
  loadKnownPosts,
  pruneExpiredKnownPosts,
  saveKnownPosts,
  upsertKnownPost,
} = require("../../lib/known_posts");
const { normalizePostTitle } = require("../../lib/url-utils");
const { loadExistingPostLinks } = require("../../lib/file-io");

/**
 * Merge a single post entry into a Map of recent posts (keyed by postId).
 * Only keeps posts whose date is within the last month window.
 * If the same postId already exists in the map:
 *   - Replace it if the new entry has a more recent date
 *   - Backfill the title if the existing entry has no title
 *
 * @param {Map} map        - Accumulator map of postId -> post entry
 * @param {Object} entry   - Raw post entry (may use different field names)
 * @param {string} groupName - Used to build a default URL if entry.url is missing
 */
function mergeRecentPost(map, entry, groupName) {
  // Normalize the post ID from whichever field name the source uses
  const postId = String(entry?.postId || entry?.id || "").trim();
  if (!postId) return;

  // Try to parse the date from whichever field name the source uses
  const rawPostDate = String(
    entry?.postDate || entry?.post_date || entry?.date || "",
  ).trim();
  if (!isWithin30Days(rawPostDate)) return; // Skip entries outside the 30-day window
  const parsed = parsePostDate(rawPostDate);
  if (!parsed) return; // Skip entries with unparseable dates

  // Build a standardized entry with consistent field names
  const normalizedEntry = {
    postId,
    url:
      entry?.url ||
      `https://www.facebook.com/groups/${groupName}/posts/${postId}`,
    postDate: parsed.toISOString(),
    postTitle: normalizePostTitle(
      entry?.postTitle || entry?.title || entry?.post_title || "",
    ),
  };

  const existing = map.get(postId);
  if (!existing) {
    // First time seeing this postId — add it
    map.set(postId, normalizedEntry);
    return;
  }

  // If the new entry has a more recent date, replace the existing one
  const existingTime = parsePostDate(existing.postDate)?.getTime() || 0;
  if (parsed.getTime() > existingTime) {
    map.set(postId, normalizedEntry);
    return;
  }

  // If existing entry is missing a title but the new one has one, backfill it
  if (!existing.postTitle && normalizedEntry.postTitle) {
    map.set(postId, {
      ...existing,
      postTitle: normalizedEntry.postTitle,
    });
  }
}

/**
 * Load all previously archived post data for a group from multiple sources,
 * merge them into a single Map, and keep only posts within the last 30 days.
 *
 * Data sources (checked in order):
 *   1. known_posts.json  — the discovery registry
 *   2. post_links.js     — the last run's output
 *   3. post_state.json   — crawl-state metadata
 *   4. data/<group>/posts/*.json — individually scraped post files
 *
 * @returns {Map<string, Object>} Map of postId -> merged post entry
 */
function loadArchivedRecentPosts(groupName) {
  const recentPosts = new Map();

  // Source 1: known_posts.json registry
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

  // Source 2: post_links.js — the output file from the previous run
  for (const entry of loadExistingPostLinks(groupName)) {
    mergeRecentPost(recentPosts, entry, groupName);
  }

  // Source 3: post_state.json — tracks crawl state per post
  const statePath = path.join("data", groupName, "post_state.json");
  if (fs.existsSync(statePath)) {
    try {
      const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
      for (const [postId, meta] of Object.entries(state || {})) {
        mergeRecentPost(
          recentPosts,
          {
            postId,
            url:
              meta?.url ||
              `https://www.facebook.com/groups/${groupName}/posts/${postId}`,
            postDate: meta?.post_date || "",
          },
          groupName,
        );
      }
    } catch (error) {
      console.log(
        `   warning: could not read post_state.json for ${groupName}: ${error.message}`,
      );
    }
  }

  // Source 4: individual post JSON files in data/<group>/posts/
  const postsDir = path.join("data", groupName, "posts");
  if (fs.existsSync(postsDir)) {
    for (const file of fs.readdirSync(postsDir)) {
      if (!file.endsWith(".json")) continue;

      const filePath = path.join(postsDir, file);
      try {
        const post = JSON.parse(fs.readFileSync(filePath, "utf8"));
        mergeRecentPost(recentPosts, post, groupName);
      } catch (error) {
        console.log(
          `   warning: could not read archived post ${filePath}: ${error.message}`,
        );
      }
    }
  }

  return recentPosts;
}

/**
 * After scanning/verifying posts, persist them into the known_posts.json registry.
 * - Upserts each discovered post (creates or updates)
 * - Prunes posts that have expired (older than the retention window)
 * - Writes the updated registry back to disk
 */
function saveKnownPostsFromDiscovery(groupName, recentPosts) {
  const registry = loadKnownPosts(groupName);
  const now = new Date().toISOString();

  // Insert or update each discovered post with a fresh "lastSeenAt" timestamp
  for (const entry of recentPosts) {
    upsertKnownPost(groupName, registry, entry, {
      lastSeenAt: now,
    });
  }

  // Remove posts that have expired beyond the retention window
  pruneExpiredKnownPosts(registry);
  // Write the cleaned-up registry back to data/<group>/known_posts.json
  saveKnownPosts(groupName, registry);
}

module.exports = {
  mergeRecentPost,
  loadArchivedRecentPosts,
  saveKnownPostsFromDiscovery,
};

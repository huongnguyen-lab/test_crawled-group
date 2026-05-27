/**
 * url-utils.js
 *
 * Utility functions for URL normalization, post ID extraction,
 * post title normalization, and building chronological group URLs.
 */

/**
 * Strip query parameters and trailing slash from a URL.
 * Used to create a canonical URL for comparison and deduplication.
 * e.g. "https://fb.com/groups/abc/posts/123?ref=notif" -> "https://fb.com/groups/abc/posts/123"
 */
function normalizeUrl(url) {
  // Convert to string (handles null/undefined), remove everything after "?", then strip trailing "/"
  return String(url || "")
    .split("?")[0]
    .replace(/\/$/, "");
}

/**
 * Extract the numeric post ID from a Facebook post URL.
 * Handles multiple FB URL patterns:
 *   - /posts/123456
 *   - /permalink/123456
 *   - ?story_fbid=123456
 * Returns empty string if no ID can be extracted.
 */
function extractPostIdFromUrl(url) {
  const clean = normalizeUrl(url);

  // Pattern 1: standard group post URL  /groups/<name>/posts/<id>
  let match = clean.match(/\/posts\/(\d+)/);
  if (match) return match[1];

  // Pattern 2: permalink-style URL  /permalink/<id>
  match = clean.match(/\/permalink\/(\d+)/);
  if (match) return match[1];

  // Pattern 3: query-param style  ?story_fbid=<id> (use raw URL since query was stripped above)
  match = String(url || "").match(/story_fbid=(\d+)/);
  if (match) return match[1];

  return "";
}

/**
 * Collapse all whitespace in a post title into single spaces and trim edges.
 * Prevents inconsistent spacing from causing duplicate entries.
 */
function normalizePostTitle(value) {
  return String(value || "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Append the ?sorting_setting=CHRONOLOGICAL query param to a group URL.
 * This makes Facebook load the feed in newest-first order instead of "Most Relevant".
 */
function buildChronologicalGroupUrl(groupUrl) {
  const url = new URL(groupUrl);
  // Ensure pathname ends with "/" so FB doesn't redirect
  if (!url.pathname.endsWith("/")) {
    url.pathname = `${url.pathname}/`;
  }
  // Set the chronological sorting parameter
  url.searchParams.set("sorting_setting", "CHRONOLOGICAL");
  return url.toString();
}

module.exports = {
  normalizeUrl,
  extractPostIdFromUrl,
  normalizePostTitle,
  buildChronologicalGroupUrl,
};

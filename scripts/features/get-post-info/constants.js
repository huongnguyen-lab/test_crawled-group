/**
 * constants.js
 *
 * Configuration constants that control the scraping behavior.
 * Centralized here so all modules share the same tuning values.
 */

// How many groups to scan in parallel (1 = sequential to avoid rate-limiting)
const GROUP_CONCURRENCY = 1;

// How many browser tabs to use in parallel when verifying individual post dates
const VERIFY_CONCURRENCY = 6;

// Maximum number of scroll iterations before giving up on a group feed
const MAX_SCROLL_ROUNDS = 450;

// After this many consecutive scrolls with no new candidates, consider the feed exhausted
const FEED_STABLE_ROUNDS = 30;

// Stop collecting candidates once we have this many unique posts from the feed
const CANDIDATE_POST_LIMIT = 50;

// Stop scrolling after this many consecutive newly discovered posts are older than 30 days
const OLD_POST_STOP_STREAK = 5;

module.exports = {
  GROUP_CONCURRENCY,
  VERIFY_CONCURRENCY,
  MAX_SCROLL_ROUNDS,
  FEED_STABLE_ROUNDS,
  CANDIDATE_POST_LIMIT,
  OLD_POST_STOP_STREAK,
};

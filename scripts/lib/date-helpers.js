/**
 * date-helpers.js
 *
 * Helper functions for validating and checking post dates.
 * Handles ambiguity detection, range checks, and 30-day window logic.
 */

// THIRTY_DAYS_MS = 30 days in milliseconds; parsePostDate parses various date formats into a Date
const { THIRTY_DAYS_MS, parsePostDate } = require("./should_crawl");

/**
 * Check whether a post date string falls within the last 30 days.
 * Returns false if the date cannot be parsed.
 */
function isWithin30Days(postDate) {
  const parsed = parsePostDate(postDate);
  // Double-bang converts to boolean; true only if parsed successfully AND within 30-day window
  return !!parsed && Date.now() - parsed.getTime() <= THIRTY_DAYS_MS;
}

function getLastMonthBoundary(now = new Date()) {
  const year = now.getFullYear();
  const month = now.getMonth();
  const day = now.getDate();

  // Last day of the previous month (handles shorter months)
  const lastDayOfPreviousMonth = new Date(year, month, 0).getDate();
  const targetDay = Math.min(day, lastDayOfPreviousMonth);
  return new Date(year, month - 1, targetDay, 0, 0, 0, 0);
}

function isWithinLastMonth(postDate) {
  const parsed = parsePostDate(postDate);
  if (!parsed) return false;
  return parsed.getTime() >= getLastMonthBoundary().getTime();
}

/**
 * Sanity-check that a parsed date is "reasonable" — not wildly in the future or past.
 * Allows up to 1 day in the future (timezone drift) and up to 2 years in the past.
 * Rejects dates that are clearly garbage (e.g. Unix epoch 0, year 2099).
 */
function isReasonablePostDate(postDate) {
  const parsed = parsePostDate(postDate);
  if (!parsed) return false;

  const now = Date.now();
  const ts = parsed.getTime();
  const maxFutureMs = 24 * 60 * 60 * 1000; // 1 day into the future
  const maxPastMs = 365 * 24 * 60 * 60 * 1000 * 2; // 2 years into the past

  // Date must be between (now - 2 years) and (now + 1 day)
  return ts <= now + maxFutureMs && ts >= now - maxPastMs;
}

/**
 * Detect date strings that are too short / ambiguous to reliably parse.
 * For example, "3/4" could be March 4 or April 3 depending on locale.
 * Vietnamese short dates like "5 tháng 4" (missing year) are also ambiguous.
 * Returns true if the text should NOT be trusted as a parseable date.
 */
function isAmbiguousDateText(raw) {
  const text = String(raw || "")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return true; // empty text is ambiguous by definition

  // "3/4" or "3-4" — no year, could be month/day or day/month
  if (/^\d{1,2}[/-]\d{1,2}$/.test(text)) return true;
  // "3/4/26" — two-digit year is unreliable
  if (/^\d{1,2}[/-]\d{1,2}[/-]\d{2}$/.test(text)) return true;
  // Vietnamese: "5 tháng 4" — day + month without year
  if (/^\d{1,2}\s+tháng\s+\d{1,2}$/i.test(text)) return true;
  // Vietnamese: "5 tháng 4 lúc 14:30" — day + month + time but still no year
  if (/^\d{1,2}\s+tháng\s+\d{1,2}\s+lúc\s+\d{1,2}[:h]\d{2}$/i.test(text))
    return true;

  return false;
}

module.exports = {
  isWithin30Days,
  isWithinLastMonth,
  isReasonablePostDate,
  isAmbiguousDateText,
};

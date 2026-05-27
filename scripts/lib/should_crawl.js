const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
const {
  isReasonableDate,
  parseAbsoluteDateToDate,
} = require("./date_utils");

function parsePostDate(value) {
  if (!value) return null;

  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }

  const raw = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}(?:[t\s]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?)?(?:z|[+-]\d{2}:?\d{2})?$/i.test(raw)) {
    const nativeDate = new Date(raw);
    if (!Number.isNaN(nativeDate.getTime()) && isReasonableDate(nativeDate)) {
      return nativeDate;
    }
  }

  const absoluteDate = parseAbsoluteDateToDate(raw);
  if (absoluteDate && isReasonableDate(absoluteDate)) {
    return absoluteDate;
  }

  const match = raw.match(
    /^(\d{2}):(\d{2}):(\d{2})\s+(\d{2})\/(\d{2})\/(\d{4})$/,
  );
  if (match) {
    const [, hh, mm, ss, dd, MM, yyyy] = match;
    const parsed = new Date(Number(yyyy), Number(MM) - 1, Number(dd), Number(hh), Number(mm), Number(ss));
    return !Number.isNaN(parsed.getTime()) && isReasonableDate(parsed) ? parsed : null;
  }

  const normalized = raw.toLowerCase().replace(/\s+/g, " ").trim();
  const now = Date.now();

  if (normalized === "yesterday" || normalized === "hôm qua") {
    return new Date(now - 24 * 60 * 60 * 1000);
  }

  const relativeMatch = normalized.match(
    /^(\d+)\s*(m|phút|min|mins|minutes|h|hr|hrs|hour|hours|giờ|tiếng|d|day|days|ngày|w|week|weeks|tuần|mo|month|months|tháng|y|yr|year|years|năm)(?:\s*(ago|trước))?$/,
  );

  if (relativeMatch) {
    const amount = Number(relativeMatch[1]);
    const unit = relativeMatch[2];

    const minuteMs = 60 * 1000;
    const hourMs = 60 * minuteMs;
    const dayMs = 24 * hourMs;

    let deltaMs = 0;
    if (/^(m|phút|min|mins|minutes)$/.test(unit)) deltaMs = amount * minuteMs;
    if (/^(h|hr|hrs|hour|hours|giờ|tiếng)$/.test(unit)) deltaMs = amount * hourMs;
    if (/^(d|day|days|ngày)$/.test(unit)) deltaMs = amount * dayMs;
    if (/^(w|week|weeks|tuần)$/.test(unit)) deltaMs = amount * 7 * dayMs;
    if (/^(mo|month|months|tháng)$/.test(unit)) deltaMs = amount * 30 * dayMs;
    if (/^(y|yr|year|years|năm)$/.test(unit)) deltaMs = amount * 365 * dayMs;

    if (deltaMs > 0) {
      const parsed = new Date(now - deltaMs);
      return isReasonableDate(parsed) ? parsed : null;
    }
  }

  return null;
}

function shouldCrawl(postId, currentCount, oldData, postDate) {
  const decision = getIncrementalDecision(postId, currentCount, oldData, postDate);
  return decision.shouldCrawl;
}

function getKnownPostRecord(postId, oldData) {
  if (!oldData || typeof oldData !== "object") return null;

  if (oldData.posts && typeof oldData.posts === "object") {
    return oldData.posts[postId] || null;
  }

  return oldData[postId] || null;
}

function getPreviousCommentCount(previous) {
  if (!previous || typeof previous !== "object") return null;

  const candidates = [
    previous.commentCount,
    previous.comment_count,
    previous.last_seen_comment_count,
  ];

  for (const value of candidates) {
    const num = Number(value);
    if (Number.isFinite(num) && num >= 0) {
      return Math.floor(num);
    }
  }

  return null;
}

function getIncrementalDecision(postId, currentCount, oldData, postDate) {
  if (!postId || typeof postId !== "string") {
    return { shouldCrawl: false, reason: "missing_post_id" };
  }

  const current = Number(currentCount);
  if (!Number.isFinite(current) || current < 0) {
    return { shouldCrawl: false, reason: "invalid_comment_count" };
  }

  const parsedPostDate = parsePostDate(postDate);
  if (!parsedPostDate) {
    return { shouldCrawl: false, reason: "invalid_post_date" };
  }

  if (Date.now() - parsedPostDate.getTime() > THIRTY_DAYS_MS) {
    return { shouldCrawl: false, reason: "older_than_30_days" };
  }

  const previous = getKnownPostRecord(postId, oldData);
  if (!previous || typeof previous !== "object") {
    return { shouldCrawl: true, reason: "new_post" };
  }

  const oldCount = getPreviousCommentCount(previous);
  if (oldCount === null) {
    return { shouldCrawl: true, reason: "missing_old_count" };
  }

  if (current > oldCount) {
    return { shouldCrawl: true, reason: "comment_count_increased" };
  }

  return { shouldCrawl: false, reason: "comment_count_unchanged" };
}

module.exports = {
  THIRTY_DAYS_MS,
  getIncrementalDecision,
  parsePostDate,
  shouldCrawl,
};

function pad2(num) {
  return String(num).padStart(2, "0");
}

const MAX_FUTURE_MS = 36 * 60 * 60 * 1000;
const MAX_REASONABLE_PAST_MS = 2 * 365 * 24 * 60 * 60 * 1000;

function formatDateTime(input) {
  if (!input) return "";

  const d = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(d.getTime())) return "";

  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())} ${pad2(d.getDate())}/${pad2(
    d.getMonth() + 1,
  )}/${d.getFullYear()}`;
}

function normalizeAbsoluteDateText(raw) {
  if (!raw) return "";

  let text = String(raw).replace(/\s+/g, " ").trim();
  if (!text) return "";

  const duplicateMatch = text.match(/^(.+?)\s+\1$/i);
  if (duplicateMatch) {
    text = duplicateMatch[1].trim();
  }

  text = text
    .replace(/\bthg\b/gi, "tháng")
    .replace(/\bngay\b/gi, "ngày")
    .replace(/\bhom qua\b/gi, "hôm qua");

  const englishMatch = text.match(
    /(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday),?\s+[a-z]+\s+\d{1,2},\s+\d{4}\s+at\s+\d{1,2}:\d{2}(?::\d{2})?\s*(?:am|pm)/i,
  );
  if (englishMatch) {
    return englishMatch[0].trim();
  }

  const vietnameseDateTimeMatch = text.match(
    /(?:thứ\s*[2-8cn],?\s*)?(?:ngày\s*)?\d{1,2}\s+tháng\s+\d{1,2}(?:\s+năm\s+\d{4}|,\s*\d{4})?(?:.*?(?:lúc|vào lúc|vao luc)?\s*\d{1,2}(?::|h)\d{2}(?::\d{2})?)?/i,
  );
  if (vietnameseDateTimeMatch) {
    return vietnameseDateTimeMatch[0].trim();
  }

  const isoMatch = text.match(
    /\d{4}-\d{2}-\d{2}[t\s]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:z|[+-]\d{2}:?\d{2})?/i,
  );
  if (isoMatch) {
    return isoMatch[0].trim();
  }

  const slashDateTimeMatch = text.match(
    /\d{1,2}[/-]\d{1,2}[/-]\d{2,4}(?:[,\s]+\d{1,2}:\d{2}(?::\d{2})?\s*(?:am|pm)?)?/i,
  );
  if (slashDateTimeMatch) {
    return slashDateTimeMatch[0].trim();
  }

  return text;
}

function buildLocalDate(year, month, day, hour = 0, minute = 0, second = 0) {
  const parsed = new Date(year, month - 1, day, hour, minute, second, 0);
  if (
    Number.isNaN(parsed.getTime()) ||
    parsed.getFullYear() !== year ||
    parsed.getMonth() !== month - 1 ||
    parsed.getDate() !== day ||
    parsed.getHours() !== hour ||
    parsed.getMinutes() !== minute ||
    parsed.getSeconds() !== second
  ) {
    return null;
  }

  return parsed;
}

function isReasonableDate(date, options = {}) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return false;

  const now = Date.now();
  const maxFutureMs = options.maxFutureMs ?? MAX_FUTURE_MS;
  const maxPastMs = options.maxPastMs ?? MAX_REASONABLE_PAST_MS;
  const ts = date.getTime();

  return ts <= now + maxFutureMs && ts >= now - maxPastMs;
}

function maybeAdjustInferredYear(parsed, explicitYear) {
  if (explicitYear) return parsed;
  if (!parsed) return null;

  const now = Date.now();
  if (parsed.getTime() <= now + MAX_FUTURE_MS) {
    return parsed;
  }

  const adjusted = buildLocalDate(
    parsed.getFullYear() - 1,
    parsed.getMonth() + 1,
    parsed.getDate(),
    parsed.getHours(),
    parsed.getMinutes(),
    parsed.getSeconds(),
  );

  return adjusted && adjusted.getTime() <= now + MAX_FUTURE_MS ? adjusted : parsed;
}

function looksLikeIsoDateText(text) {
  return /^\d{4}-\d{2}-\d{2}(?:[t\s]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?)?(?:z|[+-]\d{2}:?\d{2})?$/i.test(
    String(text || "").trim(),
  );
}

function looksLikeEnglishMonthDateText(text) {
  return /\b(january|february|march|april|may|june|july|august|september|october|november|december)\b/i.test(
    String(text || "").trim(),
  );
}

function isLikelyRelativeTime(text) {
  if (!text) return false;

  const normalized = normalizeAbsoluteDateText(text);
  if (!normalized) return false;

  return (
    normalized === "yesterday" ||
    normalized === "hôm qua" ||
    /\b\d+\s*(phút|min|mins|minutes|m)\b/i.test(normalized) ||
    /\b\d+\s*(giờ|tiếng|hour|hours|hr|hrs|h)\b/i.test(normalized) ||
    /\b\d+\s*(ngày|day|days|d)\b/i.test(normalized) ||
    /\b\d+\s*(tuần|week|weeks|w)\b/i.test(normalized) ||
    /\b\d+\s*(tháng|month|months|mo)\b/i.test(normalized) ||
    /\b\d+\s*(năm|year|years|yr|y)\b/i.test(normalized) ||
    /^\d+[mhdwy]$/i.test(normalized)
  );
}

function parseVietnameseAbsoluteDate(text) {
  const normalized = normalizeAbsoluteDateText(text);
  if (!normalized) return null;

  const now = new Date();
  const match = normalized.match(
    /(?:thứ\s*[2-8cn],?\s*)?(?:ngày\s*)?(\d{1,2})\s+tháng\s+(\d{1,2})(?:\s+năm\s+(\d{4})|,\s*(\d{4}))?(?:.*?(?:lúc|vào lúc|vao luc)?\s*(\d{1,2})(?::|h)(\d{2})(?::(\d{2}))?)?/i,
  );
  if (!match) return null;

  const day = Number(match[1]);
  const month = Number(match[2]);
  const year = Number(match[3] || match[4] || now.getFullYear());
  const explicitYear = !!(match[3] || match[4]);
  const hour = Number(match[5] || 0);
  const minute = Number(match[6] || 0);
  const second = Number(match[7] || 0);

  const parsed = buildLocalDate(year, month, day, hour, minute, second);
  return maybeAdjustInferredYear(parsed, explicitYear);
}

function parseSlashDate(text) {
  const normalized = normalizeAbsoluteDateText(text);
  if (!normalized) return null;

  const match = normalized.match(
    /^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})(?:[,\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(am|pm)?)?$/i,
  );
  if (!match) return null;

  let year = Number(match[3]);
  const explicitYear = String(match[3]).length === 4;
  if (year < 100) year += 2000;

  let hour = Number(match[4] || 0);
  const minute = Number(match[5] || 0);
  const second = Number(match[6] || 0);
  const meridiem = (match[7] || "").toLowerCase();

  if (meridiem === "pm" && hour < 12) hour += 12;
  if (meridiem === "am" && hour === 12) hour = 0;

  const parsed = buildLocalDate(year, Number(match[2]), Number(match[1]), hour, minute, second);
  return maybeAdjustInferredYear(parsed, explicitYear);
}

function parseAbsoluteDateToDate(raw) {
  if (!raw) return null;

  const text = normalizeAbsoluteDateText(raw);
  if (!text || isLikelyRelativeTime(text)) return null;

  const vietnameseDate = parseVietnameseAbsoluteDate(text);
  if (vietnameseDate) return vietnameseDate;

  const slashDate = parseSlashDate(text);
  if (slashDate) return slashDate;

  if (looksLikeIsoDateText(text)) {
    const nativeDate = new Date(text);
    if (!Number.isNaN(nativeDate.getTime()) && isReasonableDate(nativeDate)) {
      return nativeDate;
    }
  }

  if (looksLikeEnglishMonthDateText(text)) {
    const englishWithoutAt = text.replace(/\bat\b/i, "").replace(/\s+/g, " ").trim();
    const nativeEnglishDate = new Date(englishWithoutAt);
    if (!Number.isNaN(nativeEnglishDate.getTime()) && isReasonableDate(nativeEnglishDate)) {
      return nativeEnglishDate;
    }
  }

  return null;
}

function parseAbsoluteDateToISO(raw) {
  const parsed = parseAbsoluteDateToDate(raw);
  return parsed ? parsed.toISOString() : "";
}

function parseAbsoluteDateToFormatted(raw) {
  const parsed = parseAbsoluteDateToDate(raw);
  return parsed ? formatDateTime(parsed) : "";
}

function looksLikeAbsoluteDate(text) {
  if (!text) return false;

  const normalized = normalizeAbsoluteDateText(text);
  if (!normalized || isLikelyRelativeTime(normalized)) return false;

  return (
    /\d{4}/.test(normalized) ||
    /\d{1,2}\s+tháng\s+\d{1,2}/i.test(normalized) ||
    /\d{1,2}[/-]\d{1,2}[/-]\d{2,4}/.test(normalized) ||
    /\b(lúc|at)\b/i.test(normalized) ||
    /\b(january|february|march|april|may|june|july|august|september|october|november|december)\b/i.test(
      normalized,
    )
  );
}

function isValidAbsoluteDate(text) {
  return !!parseAbsoluteDateToDate(text);
}

function parseRelativeDateToFormatted(hint, referenceDate) {
  const ref = referenceDate instanceof Date ? referenceDate : new Date();
  const normalized = String(hint || "").replace(/\s+/g, " ").trim().toLowerCase();
  if (!normalized) return "";

  const minuteMs = 60 * 1000;
  const hourMs = 60 * minuteMs;
  const dayMs = 24 * hourMs;

  if (normalized === "yesterday" || normalized === "hôm qua") {
    return formatDateTime(new Date(ref.getTime() - dayMs));
  }

  const match = normalized.match(
    /^(\d+)\s*(m|phút|min|mins|minutes|h|hr|hrs|hour|hours|giờ|tiếng|d|day|days|ngày|w|week|weeks|tuần|mo|month|months|tháng|y|yr|year|years|năm)(?:\s*(?:ago|trước))?$/,
  );
  if (!match) return "";

  const amount = Number(match[1]);
  const unit = match[2];
  let deltaMs = 0;

  if (/^(m|phút|min|mins|minutes)$/.test(unit)) deltaMs = amount * minuteMs;
  else if (/^(h|hr|hrs|hour|hours|giờ|tiếng)$/.test(unit)) deltaMs = amount * hourMs;
  else if (/^(d|day|days|ngày)$/.test(unit)) deltaMs = amount * dayMs;
  else if (/^(w|week|weeks|tuần)$/.test(unit)) deltaMs = amount * 7 * dayMs;
  else if (/^(mo|month|months|tháng)$/.test(unit)) deltaMs = amount * 30 * dayMs;
  else if (/^(y|yr|year|years|năm)$/.test(unit)) deltaMs = amount * 365 * dayMs;

  if (!deltaMs) return "";
  const parsed = new Date(ref.getTime() - deltaMs);
  return isReasonableDate(parsed) ? formatDateTime(parsed) : "";
}

module.exports = {
  formatDateTime,
  isReasonableDate,
  isLikelyRelativeTime,
  isValidAbsoluteDate,
  looksLikeAbsoluteDate,
  normalizeAbsoluteDateText,
  pad2,
  parseAbsoluteDateToDate,
  parseAbsoluteDateToFormatted,
  parseAbsoluteDateToISO,
  parseRelativeDateToFormatted,
};

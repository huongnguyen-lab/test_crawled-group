const fs = require("fs");
const path = require("path");

const { THIRTY_DAYS_MS, parsePostDate } = require("./should_crawl");
const { isWithinLastMonth } = require("./date-helpers");

function getGroupDir(groupName) {
  return path.resolve(__dirname, `../../data/${groupName}`);
}

function ensureGroupDir(groupName) {
  const dir = getGroupDir(groupName);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

function getKnownPostsPath(groupName) {
  return path.join(getGroupDir(groupName), "known_posts.json");
}

function createEmptyKnownPosts(groupName) {
  return {
    groupName,
    updatedAt: "",
    posts: {},
  };
}

function normalizeCount(value) {
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? Math.floor(num) : 0;
}

function buildDefaultPostUrl(groupName, postId) {
  return `https://www.facebook.com/groups/${groupName}/posts/${postId}`;
}

function normalizeKnownPost(groupName, postId, input = {}) {
  const normalizedPostId = String(postId || input.postId || "").trim();
  if (!normalizedPostId) return null;

  const parsedPostDate = parsePostDate(input.postDate || input.post_date || "");
  const postDate = parsedPostDate ? parsedPostDate.toISOString() : "";

  return {
    postId: normalizedPostId,
    postUrl: String(input.postUrl || input.url || buildDefaultPostUrl(groupName, normalizedPostId)).trim(),
    postDate,
    commentCount: normalizeCount(input.commentCount ?? input.comment_count),
    lastSeenAt: String(input.lastSeenAt || input.last_seen_at || "").trim(),
    lastCheckedAt: String(input.lastCheckedAt || input.last_checked || "").trim(),
  };
}

function loadKnownPosts(groupName) {
  const filePath = getKnownPostsPath(groupName);
  if (!fs.existsSync(filePath)) {
    return createEmptyKnownPosts(groupName);
  }

  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    const registry = createEmptyKnownPosts(groupName);
    registry.updatedAt = String(parsed?.updatedAt || "").trim();

    for (const [postId, value] of Object.entries(parsed?.posts || {})) {
      const normalized = normalizeKnownPost(groupName, postId, value);
      if (!normalized) continue;
      registry.posts[normalized.postId] = normalized;
    }

    return registry;
  } catch (error) {
    console.log(`⚠️ Không đọc được known_posts.json của ${groupName}: ${error.message}`);
    return createEmptyKnownPosts(groupName);
  }
}

function saveKnownPosts(groupName, registry) {
  ensureGroupDir(groupName);
  const filePath = getKnownPostsPath(groupName);
  const payload = {
    groupName,
    updatedAt: new Date().toISOString(),
    posts: registry?.posts || {},
  };

  fs.writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  return filePath;
}

function upsertKnownPost(groupName, registry, input, overrides = {}) {
  const postId = String(input?.postId || "").trim();
  if (!postId) return null;

  const previous = registry.posts?.[postId] || {};
  const merged = normalizeKnownPost(groupName, postId, {
    ...previous,
    ...input,
    ...overrides,
  });

  if (!merged) return null;
  registry.posts[postId] = merged;
  return merged;
}

function isPostWithinDays(postDate, days = 30) {
  const parsed = parsePostDate(postDate);
  if (!parsed) return false;
  return Date.now() - parsed.getTime() <= days * 24 * 60 * 60 * 1000;
}

function pruneExpiredKnownPosts(registry) {
  for (const [postId, post] of Object.entries(registry.posts || {})) {
    if (!isWithinLastMonth(post.postDate)) {
      delete registry.posts[postId];
    }
  }
}

function listRecentKnownPosts(registry) {
  return Object.values(registry.posts || {}).filter((post) =>
    isWithinLastMonth(post.postDate),
  );
}

module.exports = {
  buildDefaultPostUrl,
  createEmptyKnownPosts,
  getKnownPostsPath,
  isPostWithinDays,
  listRecentKnownPosts,
  loadKnownPosts,
  normalizeKnownPost,
  pruneExpiredKnownPosts,
  saveKnownPosts,
  upsertKnownPost,
};

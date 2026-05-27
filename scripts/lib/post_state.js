const fs = require("fs");
const path = require("path");
const {
  buildDefaultPostUrl,
  listRecentKnownPosts,
  loadKnownPosts,
} = require("./known_posts");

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

function getPostStatePath(groupName) {
  return path.join(getGroupDir(groupName), "post_state.json");
}

function getPerPostCommentsDir(groupName) {
  return path.join(getGroupDir(groupName), "comments");
}

function getPerPostContentDir(groupName) {
  return path.join(getGroupDir(groupName), "posts");
}

function ensurePerPostCommentsDir(groupName) {
  const dir = getPerPostCommentsDir(groupName);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

function ensurePerPostContentDir(groupName) {
  const dir = getPerPostContentDir(groupName);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

function loadPostState(groupName) {
  const statePath = getPostStatePath(groupName);
  if (!fs.existsSync(statePath)) {
    return {};
  }

  try {
    const raw = fs.readFileSync(statePath, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch (error) {
    console.log(`⚠️ Không đọc được post_state.json của ${groupName}: ${error.message}`);
    return {};
  }
}

function savePostState(groupName, state) {
  ensureGroupDir(groupName);
  const statePath = getPostStatePath(groupName);
  fs.writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  return statePath;
}

function normalizePostEntry(groupName, entry) {
  if (typeof entry === "string" || typeof entry === "number") {
    const postId = String(entry).trim();
    if (!postId) return null;

    return {
      postId,
      url: `https://www.facebook.com/groups/${groupName}/posts/${postId}`,
      postDate: "",
    };
  }

  if (!entry || typeof entry !== "object") {
    return null;
  }

  const postId = String(entry.postId || entry.id || "").trim();
  if (!postId) {
    return null;
  }

  return {
    postId,
    url: entry.url || entry.postUrl || buildDefaultPostUrl(groupName, postId),
    postDate: entry.postDate || entry.date || "",
  };
}

function loadLinksForGroup(groupName) {
  const knownPosts = loadKnownPosts(groupName);
  const knownLinks = listRecentKnownPosts(knownPosts)
    .map((entry) =>
      normalizePostEntry(groupName, {
        postId: entry.postId,
        url: entry.postUrl,
        postDate: entry.postDate,
      }),
    )
    .filter(Boolean);

  if (knownLinks.length) {
    return knownLinks;
  }

  const linksPath = path.resolve(__dirname, `../../data/${groupName}/post_links.js`);

  if (!fs.existsSync(linksPath)) {
    console.log(`❌ Không tìm thấy file links cho group: ${groupName}`);
    return [];
  }

  try {
    delete require.cache[require.resolve(linksPath)];
    const links = require(linksPath);

    if (!Array.isArray(links)) {
      console.log(`❌ File post_links.js của group ${groupName} không phải array`);
      return [];
    }

    return links.map((entry) => normalizePostEntry(groupName, entry)).filter(Boolean);
  } catch (error) {
    console.log(`❌ Lỗi load links của group ${groupName}: ${error.message}`);
    return [];
  }
}

module.exports = {
  ensureGroupDir,
  ensurePerPostCommentsDir,
  ensurePerPostContentDir,
  getGroupDir,
  getPerPostCommentsDir,
  getPerPostContentDir,
  getPostStatePath,
  loadLinksForGroup,
  loadPostState,
  normalizePostEntry,
  savePostState,
};

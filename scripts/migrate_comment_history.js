const fs = require("fs");
const path = require("path");

const { groupNames } = require("./config/groups");
const { ensurePerPostCommentsDir, getPerPostCommentsDir, loadPostState, savePostState } = require("./lib/post_state");
const { parsePostDate } = require("./lib/should_crawl");

function parseCsvLine(line) {
  const values = [];
  let current = "";
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    const next = line[i + 1];

    if (char === '"') {
      if (inQuotes && next === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }

    if (char === "," && !inQuotes) {
      values.push(current);
      current = "";
      continue;
    }

    current += char;
  }

  values.push(current);
  return values;
}

function readCsvRows(filePath) {
  if (!fs.existsSync(filePath)) {
    return [];
  }

  const content = fs.readFileSync(filePath, "utf8").replace(/^\ufeff/, "");
  const lines = content.split(/\r?\n/).filter(Boolean);
  if (lines.length <= 1) {
    return [];
  }

  return lines.slice(1).map(parseCsvLine);
}

function extractPostIdFromUrl(url) {
  const match = String(url || "").match(/\/posts\/(\d+)/);
  return match ? match[1] : "";
}

function normalizePostDate(value) {
  const parsed = parsePostDate(value);
  return parsed ? parsed.toISOString() : "";
}

function migrateGroup(groupName) {
  const groupDir = path.resolve(__dirname, `../data/${groupName}`);
  const mergedCommentsPath = path.join(groupDir, "comments.csv");
  const fullContentPath = path.join(groupDir, "full_content.csv");

  if (!fs.existsSync(mergedCommentsPath)) {
    console.log(`Skip ${groupName}: no comments.csv`);
    return;
  }

  ensurePerPostCommentsDir(groupName);

  const fullContentRows = readCsvRows(fullContentPath);
  const postDates = new Map();
  for (const row of fullContentRows) {
    const [postId, , date] = row;
    if (postId) {
      postDates.set(postId, date || "");
    }
  }

  const commentRows = readCsvRows(mergedCommentsPath);
  const groupedByPost = new Map();

  for (const row of commentRows) {
    const postUrl = row[3] || "";
    const postId = extractPostIdFromUrl(postUrl);
    if (!postId) continue;

    if (!groupedByPost.has(postId)) {
      groupedByPost.set(postId, []);
    }

    groupedByPost.get(postId).push(row);
  }

  const state = loadPostState(groupName);
  let createdFiles = 0;

  for (const [postId, rows] of groupedByPost.entries()) {
    const perPostPath = path.join(getPerPostCommentsDir(groupName), `${postId}.csv`);

    if (!fs.existsSync(perPostPath)) {
      const header = "\ufeffDate,Comment_ID,Reply_To_ID,Post_URL,Content\n";
      const body = rows.map((row) => row.map((value) => `"${String(value ?? "").replace(/"/g, '""')}"`).join(",")).join("\n");
      fs.writeFileSync(perPostPath, header + body, "utf8");
      createdFiles += 1;
    }

    const previous = state[postId] && typeof state[postId] === "object" ? state[postId] : {};
    state[postId] = {
      ...previous,
      comment_count: Number(previous.comment_count) > 0 ? Number(previous.comment_count) : rows.length,
      last_seen_comment_count: Number(previous.last_seen_comment_count) > 0 ? Number(previous.last_seen_comment_count) : rows.length,
      last_crawled_row_count: Number(previous.last_crawled_row_count) > 0 ? Number(previous.last_crawled_row_count) : rows.length,
      last_checked: previous.last_checked || new Date().toISOString(),
      post_date: previous.post_date || normalizePostDate(postDates.get(postId)) || "",
    };
  }

  const statePath = savePostState(groupName, state);
  console.log(`Migrated ${groupName}: per-post files created=${createdFiles}, state=${statePath}`);
}

for (const groupName of groupNames) {
  migrateGroup(groupName);
}

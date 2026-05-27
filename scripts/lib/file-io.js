/**
 * file-io.js
 *
 * File read/write helpers for loading existing post data
 * and saving JavaScript module files to disk.
 */

const fs = require("fs");
const path = require("path");

/**
 * Load the previously saved post_links.js for a group.
 * Returns an array of post entries, or [] if the file doesn't exist or is unreadable.
 * Clears the require cache first to avoid stale data within the same process.
 */
function loadExistingPostLinks(groupName) {
  const filePath = path.join("data", groupName, "post_links.js");
  if (!fs.existsSync(filePath)) return [];

  try {
    // Clear Node's require cache so we always get the latest version from disk
    delete require.cache[require.resolve(path.resolve(filePath))];
    const links = require(path.resolve(filePath));
    return Array.isArray(links) ? links : [];
  } catch (error) {
    console.log(
      `   warning: could not read existing post_links.js for ${groupName}: ${error.message}`,
    );
    return [];
  }
}

/**
 * Write a JavaScript module file that exports the given value as JSON.
 * Output format:  module.exports = { ... };
 * Used to save post_links.js and post_candidates.js.
 */
function saveJsModule(filePath, value) {
  const content = `module.exports = ${JSON.stringify(value, null, 4)};\n`;
  fs.writeFileSync(filePath, content, "utf8");
}

module.exports = {
  loadExistingPostLinks,
  saveJsModule,
};

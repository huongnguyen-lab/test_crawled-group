const groupUrls = [
  // "https://www.facebook.com/groups/hoireviewbaohiem",
  // "https://www.facebook.com/groups/1596589817017884",
  // "https://www.facebook.com/groups/436672700169975", //baohiemvatchat//
  // "https://www.facebook.com/groups/1365136861495831",
  // "https://www.facebook.com/groups/congdongtuvanvienbaohiem",
  // "https://www.facebook.com/groups/591670618953174",
  // "https://www.facebook.com/groups/742802284045182",
  // "https://www.facebook.com/groups/giaidapthacmacbaohiem23242566",
  // "https://www.facebook.com/groups/273619486330505",
  // "https://www.facebook.com/groups/hoiphuhuynhtinhnamdinh",
  "http://facebook.com/groups/baohiemprudentialvietnam",
  "https://www.facebook.com/groups/tuvanbaohiemnhanthovn",

];

/**
 * Per-group overrides. Key is the group name (slug from the URL).
 * Supported fields:
 *   candidatePostLimit {number} — override the default CANDIDATE_POST_LIMIT for this group
 */
const groupConfig = {
  // hoiphuhuynhtinhnamdinh: { candidatePostLimit: 80 },
};

function extractGroupName(groupUrl) {
  const match = String(groupUrl || "").match(/groups\/([a-zA-Z0-9.]+)/i);
  return match ? match[1] : "";
}

const groupNames = groupUrls.map(extractGroupName).filter(Boolean);

module.exports = {
  extractGroupName,
  groupConfig,
  groupNames,
  groupUrls,
};
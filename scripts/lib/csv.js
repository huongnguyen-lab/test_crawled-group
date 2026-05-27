function csvEscape(value) {
  return `"${String(value ?? "")
    .replace(/"/g, '""')
    .replace(/\n+/g, " ")
    .replace(/\s+/g, " ")
    .trim()}"`;
}

module.exports = {
  csvEscape,
};
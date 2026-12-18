'use strict';
const decoder = new TextDecoder('utf-8', { fatal: true });
module.exports = function isValidUTF8(buf) {
  try { decoder.decode(buf); return true; } catch { return false; }
};

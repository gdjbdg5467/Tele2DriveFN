'use strict';
// 纯 JS 实现，接口与 websocket 用到的 bufferutil 部分一致。
function mask(source, maskBytes, output, offset, length) {
  const n = length === undefined ? source.length : length;
  for (let i = 0; i < n; i++) output[offset + i] = source[i] ^ maskBytes[i & 3];
}
function unmask(data, maskBytes) {
  for (let i = 0; i < data.length; i++) data[i] = data[i] ^ maskBytes[i & 3];
}
function createMask() { return require('crypto').randomBytes(4); }
module.exports = { mask, unmask, createMask };

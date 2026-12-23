"use strict";

function parseHotwords(value) {
  const text = Array.isArray(value) ? value.filter((word) => typeof word === "string").join("\n") : String(value || "");
  return [...new Set(text.split(/[\s\p{P}\p{S}\p{C}]+/u).filter(Boolean))];
}

function effectiveHotwords(globalWords, meeting = {}) {
  const excluded = new Set(parseHotwords(meeting.excludedHotwords));
  return parseHotwords([
    ...parseHotwords(meeting.hotwords),
    ...(meeting.useGlobalHotwords === false ? [] : parseHotwords(globalWords)),
  ]).filter((word) => !excluded.has(word));
}

function validateHotwords(value) {
  const words = parseHotwords(value);
  if (words.length > 128) throw new Error("腾讯云最多支持 128 个热词，请减少后再试");
  const tooLong = words.find((word) => Buffer.byteLength(word, "utf8") > 30);
  if (tooLong) throw new Error(`热词“${tooLong}”过长，请使用简短的人名或术语（中文最多 10 字，英文最多 30 字母）`);
  return words;
}

function tencentHotwords(words) {
  // Ordinary emphasis; never opt users into forced homophone replacement.
  return validateHotwords(words).map((word) => `${word}|5`).join(",");
}

module.exports = { parseHotwords, effectiveHotwords, validateHotwords, tencentHotwords };

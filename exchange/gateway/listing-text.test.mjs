import assert from "node:assert/strict";
import { test } from "node:test";
import { DESCRIPTION_LIMITS, clipText, listingDescriptions } from "./listing-text.mjs";

test("clipText: short text is only trimmed; long text ends at a sentence, else at a word with …, never mid-word", () => {
  assert.equal(clipText("  Counts reps.  ", 50), "Counts reps.");
  assert.equal(clipText(null, 10), "");

  const en = "Recognises 11 exercises from a video. Counts verified reps and names the most common form mistakes.";
  assert.equal(clipText(en, 70), "Recognises 11 exercises from a video.", "whole sentences when that keeps at least half");
  assert.equal(clipText(en, 80), "Recognises 11 exercises from a video. Counts verified reps and names the most…", "else as many whole words as fit");
  const words = clipText(en, 30);
  assert.equal(words, "Recognises 11 exercises from…");
  assert.ok(words.length <= 30);
  assert.equal(clipText("Version 3.5 handles squats and lunges well", 20), "Version 3.5 handles…", "a decimal point is not a sentence end");

  const zh = "识别视频里的 11 种动作，数出合格次数，并指出最常见的动作错误。也能看八段锦。";
  assert.equal(clipText(zh, 36), "识别视频里的 11 种动作，数出合格次数，并指出最常见的动作错误。");
  const clause = clipText("识别视频里的十一种动作，数出合格次数并指出最常见的动作错误", 20);
  assert.equal(clause, "识别视频里的十一种动作…", "Chinese has no spaces, so it is cut at a comma");
  assert.equal(clipText("一二三四五六七八九十一二三四五六七八九十", 10), "一二三四五六七八九…", "with nowhere better it is cut at the limit");
  assert.equal(clipText(`${"a".repeat(8)}😀😀`, 10), `${"a".repeat(8)}…`, "never half of an emoji");

  for (const [text, max] of [[en, 45], [zh, 12], ["x".repeat(500), 400]]) assert.ok(clipText(text, max).length <= max, `${max}`);
});

test("listingDescriptions: Chinese up to 400, English up to 800, and one language stands for both", () => {
  assert.deepEqual(DESCRIPTION_LIMITS, { description: 400, descriptionEn: 800 });
  const en = `${"Counts verified reps and names the most common mistakes. ".repeat(10)}`.trim(); // 579 characters
  const both = listingDescriptions("数出合格次数", en);
  assert.equal(both.description, "数出合格次数");
  assert.equal(both.descriptionEn, en, "an English description twice the Chinese limit is kept whole");

  const onlyEn = listingDescriptions("", en);
  assert.equal(onlyEn.descriptionEn, en);
  assert.ok(onlyEn.description.length <= 400 && onlyEn.description.endsWith("mistakes."), "the Chinese slot takes whole English sentences");
  assert.deepEqual(listingDescriptions("数出合格次数", undefined), { description: "数出合格次数", descriptionEn: "数出合格次数" });
  assert.deepEqual(listingDescriptions(undefined, undefined), { description: "", descriptionEn: "" });
});

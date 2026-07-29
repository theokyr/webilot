import test from "node:test";
import assert from "node:assert/strict";
import { decodeFrame, nearMisses, repairTransport } from "../packages/core/src/transport.js";
test("decodes an exact fenced or raw JSON frame", () => {
  assert.equal(decodeFrame('```json\n{"x":1}\n```'), '{"x":1}');
  assert.equal(decodeFrame('{"x":1}'), '{"x":1}');
  assert.equal(decodeFrame('\n  {"x":1} \r\n'), '{"x":1}');
});
test("tolerates whitespace around the frame but not content", () => {
  // Copying a rendered block routinely appends a trailing newline.
  for (const v of [
    '```json\n{"x":1}\n```\n',
    '\n```json\n{"x":1}\n```\n\n',
    '```json\r\n{"x":1}\r\n```\r\n',
  ])
    assert.equal(decodeFrame(v), '{"x":1}');
  assert.throws(() => decodeFrame('```json\n{"x":1}\n```\n.'));
  assert.throws(() => decodeFrame('```json\n{"x":1}\n```\nthanks!'));
});
test("rejects prose, wrong labels, and nested fences", () => {
  for (const v of [
    "prose\n```json\n{}\n```",
    "```JSON\n{}\n```",
    "```json\n```x```\n```",
    "prose {}",
    "{} trailing",
  ])
    assert.throws(() => decodeFrame(v));
});
test("raw JSON may carry backticks that would collide with an outer Markdown fence", () => {
  assert.equal(decodeFrame('{"text":"```"}'), '{"text":"```"}');
});
test("repairs only enumerated lexical corruptions", () => {
  const value = '{"x": \\[1,2\\], "s":"a\\`b", "keep":"\\\\["}';
  const result = repairTransport(value);
  assert.equal(result.text, '{"x": [1,2], "s":"a`b", "keep":"\\\\["}');
  assert.deepEqual(
    result.repairs.map((x) => x.code),
    ["array-bracket-escape", "array-bracket-escape", "backtick-string-escape"],
  );
});
test("leaves an escaped backslash before a backtick untouched", () => {
  // A diff of shell source produces this constantly: echo \`date\`
  const value = JSON.stringify({ unifiedDiff: "echo \\`date\\`\n" });
  const result = repairTransport(value);
  assert.equal(result.text, value);
  assert.deepEqual(result.repairs, []);
  assert.deepEqual(JSON.parse(result.text), { unifiedDiff: "echo \\`date\\`\n" });
});
test("near-miss diagnostics ignore legitimately escaped backslashes", () => {
  assert.deepEqual(nearMisses('{"a":"x"}\\{'), [9]);
  assert.deepEqual(nearMisses('{"a":"b\\\\"}'), []);
});

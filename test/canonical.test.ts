import test from "node:test";
import assert from "node:assert/strict";
import { canonicalize, sha256 } from "../packages/core/src/canonical.js";
test("canonicalization sorts object keys and is deterministic", () => {
  assert.equal(canonicalize({ b: 1, a: "x", c: [true, null] }), '{"a":"x","b":1,"c":[true,null]}');
  assert.equal(sha256("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
});
test("canonicalization rejects invalid Unicode", () =>
  assert.throws(() => canonicalize("\ud800"), /Unicode/));

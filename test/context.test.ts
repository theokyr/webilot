import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, symlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveContextAsks } from "../packages/core/src/ask-policy.js";
import {
  fitSelection,
  normalizeSearchScope,
  parseSelection,
  sourceLineCount,
} from "../packages/core/src/context.js";
import { packContext } from "../packages/core/src/budget.js";
import type { RequestContextAction } from "../packages/domain/src/protocol.js";
import { fileContext, MAX_SOURCE_PREVIEW_BYTES } from "../packages/infra/src/file-context.js";
test("selection parsing preserves open ranges", () => {
  assert.deepEqual(parseSelection("src/a.ts:3-"), { path: "src/a.ts", start: 3, end: null });
  assert.throws(() => parseSelection("../x"));
  assert.throws(() => parseSelection("x:4-2"));
});
test("search scopes use a conservative repository-relative glob grammar", () => {
  assert.equal(normalizeSearchScope("src\\**\\*.ts"), "src/**/*.ts");
  assert.throws(() => normalizeSearchScope(":(exclude)src/**"), /Unsafe search scope/);
  assert.throws(() => normalizeSearchScope("../src/**"), /Ambiguous search scope/);
  assert.throws(() => normalizeSearchScope("src/ab**cd"), /Ambiguous search scope/);
  const action: RequestContextAction = {
    type: "request_context",
    requests: [
      {
        ask: "search",
        query: "needle",
        scope: ":(exclude)src/**",
        reason: "find it",
      },
    ],
  };
  assert.deepEqual(resolveContextAsks("0001", 0, action, [])[0]?.entry, {
    id: "0001.0.0",
    turnId: "0001",
    kind: "search",
    display: 'search "needle" with unsafe scope',
    reason: "find it",
    status: "refused",
    refusal: "unsafe_path",
  });
});
test("source context preserves EOF newline metadata and blocks escaping symlinks", async () => {
  const root = await mkdtemp(join(tmpdir(), "webilot-test-"));
  try {
    await mkdir(join(root, "src"));
    await writeFile(join(root, "src", "a.ts"), "one\ntwo\n");
    const item = await fileContext.sourceItem(root, { path: "src/a.ts", start: 2, end: null }, 1);
    assert.match(item.content, /two\n\[\[webilot:eof final-newline-present\]\]$/);
    await symlink("/etc/hosts", join(root, "src", "escape"));
    await assert.rejects(fileContext.sourceItem(root, { path: "src/escape" }, 2), /escapes/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
test("interactive source previews are byte-bounded", async () => {
  const root = await mkdtemp(join(tmpdir(), "webilot-test-"));
  try {
    await writeFile(join(root, "large.txt"), Buffer.alloc(MAX_SOURCE_PREVIEW_BYTES + 1, 97));
    await assert.rejects(
      fileContext.previewItem(root, { path: "large.txt" }, 1),
      /Source preview exceeds/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
test("skills are direct children, case-resolved, and budgeted whole", async () => {
  const root = await mkdtemp(join(tmpdir(), "webilot-test-"));
  try {
    await mkdir(join(root, ".github", "skills", "Testing"), { recursive: true });
    await writeFile(join(root, ".github", "skills", "Testing", "SKILL.md"), "rules");
    assert.deepEqual(await fileContext.discoverSkills(root, []), ["Testing"]);
    assert.equal((await fileContext.skillItem(root, "testing", 1, [])).label, "skill:Testing");
    const items = [
      {
        id: "a",
        kind: "instruction" as const,
        label: "a",
        content: "",
        priority: 100,
        estimatedTokens: 5,
      },
      {
        id: "b",
        kind: "source" as const,
        label: "b",
        content: "",
        priority: 90,
        estimatedTokens: 8,
      },
    ];
    const packed = packContext(items, 10, 2);
    assert.deepEqual(
      packed.included.map((x) => x.id),
      ["a"],
    );
    assert.deepEqual(
      packed.omitted.map((x) => x.id),
      ["b"],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a range is fitted to the lines a file has, and only when it runs past them", () => {
  const p = "a.ts";
  assert.equal(sourceLineCount("a\nb\nc\n"), 3);
  assert.equal(sourceLineCount("a\nb\nc"), 3);
  assert.equal(sourceLineCount(""), 1);
  const same = [{ path: p }, { path: p, start: 2, end: 3 }, { path: p, start: 3, end: null }];
  for (const selection of same) assert.equal(fitSelection(selection, 3), selection);
  assert.deepEqual(fitSelection({ path: p, start: 2, end: 99 }, 3), { path: p, start: 2, end: 3 });
  assert.deepEqual(fitSelection({ path: p, start: 3, end: 9 }, 3), { path: p, start: 3, end: 3 });
  // Past EOF entirely: the same width, ending at the last line, never before line 1.
  assert.deepEqual(fitSelection({ path: p, start: 50, end: 51 }, 10), {
    path: p,
    start: 9,
    end: 10,
  });
  assert.deepEqual(fitSelection({ path: p, start: 50, end: 90 }, 10), {
    path: p,
    start: 1,
    end: 10,
  });
  assert.deepEqual(fitSelection({ path: p, start: 50, end: null }, 10), {
    path: p,
    start: 10,
    end: 10,
  });
  assert.deepEqual(fitSelection({ path: p, start: 4, end: 4 }, 0), { path: p, start: 1, end: 1 });
});

test("the line count a fitted ask uses is read inside the repository only", async () => {
  const root = await mkdtemp(join(tmpdir(), "webilot-lines-"));
  try {
    await writeFile(join(root, "a.txt"), "1\n2\n");
    assert.equal(await fileContext.sourceLineCount(root, "a.txt"), 2);
    await assert.rejects(fileContext.sourceLineCount(root, "../a.txt"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

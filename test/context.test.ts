import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, symlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseSelection } from "../packages/core/src/context.js";
import { packContext } from "../packages/core/src/budget.js";
import { fileContext } from "../packages/infra/src/file-context.js";
test("selection parsing preserves open ranges", () => {
  assert.deepEqual(parseSelection("src/a.ts:3-"), { path: "src/a.ts", start: 3, end: null });
  assert.throws(() => parseSelection("../x"));
  assert.throws(() => parseSelection("x:4-2"));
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

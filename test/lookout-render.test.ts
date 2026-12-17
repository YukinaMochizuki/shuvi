import { describe, expect, test } from "bun:test";
import { nodeLine, renderFind, renderRead, type NodeOut, type ReadAnswer } from "../src/capabilities/lookout/render.ts";

/** A node lookout merged (its docs/merge.md, section 3): the other keys on its line, and a read saying the id it was merged from and what was merged into it. */

const S = "11111111-1111-1111-1111-111111111111";
const A = "22222222-2222-2222-2222-222222222222";
const merged: NodeOut = {
  id: S,
  kind: "account.twitter",
  ext_key: "twitter:account:42",
  keys: ["twitter:account:42", "x:account:foo"],
  scope: "shared",
  attrs: { name: "Foo" },
  first_seen: "2026-11-01T00:00:00Z",
};
const plain: NodeOut = { id: A, kind: "person", ext_key: null, keys: [], scope: "shared", attrs: { name: "Ann" }, first_seen: "2026-11-01T00:00:00Z" };

describe("a merged node in lookout's answers", () => {
  test("a line names the keys merges brought; a node with one key reads as before", () => {
    expect(nodeLine(merged, "UTC")).toContain("(key twitter:account:42, also x:account:foo)");
    expect(nodeLine({ ...merged, keys: ["twitter:account:42"] }, "UTC")).toContain("(key twitter:account:42)");
    expect(nodeLine(plain, "UTC")).not.toContain("also");
    expect(renderFind({ rows: [merged] }, "UTC", 30)).toContain("also x:account:foo");
  });

  test("a read by an old id says it was merged from it; the survivor lists its other keys and what was merged into it", () => {
    const a: ReadAnswer = {
      node: merged,
      links: {},
      redirected_from: A,
      merged: [{ id: A, kind: "account.x", keys: ["x:account:foo"], at: "2026-12-17T10:00:00Z", by: "rule:merge-handles", merge: "m1" }],
    };
    const out = renderRead(a, "UTC");
    expect(out).toContain(`Merged from ${A}: that id was merged into this node`);
    expect(out).toContain("Also keyed: x:account:foo");
    expect(out).toContain(`Merged into it: ${A} account.x (x:account:foo), 2026-12-17 by rule:merge-handles`);
  });

  test("a node never merged reads without any of it", () => {
    const out = renderRead({ node: plain, links: {} }, "UTC");
    expect(out).not.toContain("Merged");
    expect(out).not.toContain("Also keyed");
  });
});

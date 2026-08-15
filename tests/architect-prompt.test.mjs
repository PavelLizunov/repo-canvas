import assert from "node:assert/strict";
import test from "node:test";

import { architectPrompt, reconcileReplacement } from "../repo-canvas/scripts/architect.mjs";

test("architect prompt stays reason-first and ignores its generated map as evidence", () => {
  const prompt = architectPrompt({ snapshot: { areas: [], entities: [], relations: [] }, refresh: false });
  assert.match(prompt, /Never inspect \.repo-canvas/);
  assert.match(prompt, /primary end-to-end flows/);
  assert.match(prompt, /three entities is usually over-compressed/);
  assert.match(prompt, /omission alone never means deletion/);
});

test("complete regeneration retires only concepts absent from the returned map", () => {
  const reconciled = reconcileReplacement({
    areas: [{ id: "kept-area" }], entities: [{ id: "new-entity" }], relations: [],
    removedAreaIds: [], removedEntityIds: [], removedRelationIds: [],
  }, {
    areas: [{ id: "kept-area" }, { id: "old-area" }],
    entities: [{ id: "old-entity" }], relations: [{ id: "old-relation" }],
  });
  assert.deepEqual(reconciled.removedAreaIds, ["old-area"]);
  assert.deepEqual(reconciled.removedEntityIds, ["old-entity"]);
  assert.deepEqual(reconciled.removedRelationIds, ["old-relation"]);
});

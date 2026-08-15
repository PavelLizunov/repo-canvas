import { getSnapshot } from "./canvas-store.mjs";
import { projectRoot } from "./project-root.mjs";
import { runCodexStructured } from "./model-runtime.mjs";
import { ARCHITECT_OUTPUT_SCHEMA, applyArchitecture } from "./semantic-model.mjs";

function compactCurrentMap(snapshot) {
  return {
    areas: snapshot.areas.map(({ id, title, note }) => ({ id, title, note })),
    entities: snapshot.entities.map(({ id, areaId, label, status, purpose, path }) => ({ id, areaId, label, status, purpose, path })),
    relations: snapshot.relations.map(({ id, from, to, label, status }) => ({ id, from, to, label, status })),
  };
}

export function architectPrompt({ snapshot, refresh, replace = false }) {
  const current = refresh ? JSON.stringify(compactCurrentMap(snapshot)) : "No prior semantic map exists.";
  return `You are Repo Canvas Architect. Explain this repository as a compact structural map that lets a newcomer understand in a few minutes why the system exists and which major logical blocks make it work.

Inspect the repository read-only. Never inspect .repo-canvas or use a previously generated map as implementation evidence. Start with manifests, primary product documentation and public entry points, then read representative production code to verify the explanation. Do not modify files and do not call Repo Canvas commands.

Build the map in this order:
1. Product boundaries: areas are independently used, shipped or operated products, not technical layers or feature buckets.
2. Human reasons and primary end-to-end flows: identify what enters, which decisions and transformations occur, where important state lives, and what leaves the system.
3. Durable responsibilities: entities are major logical blocks with distinct contracts, owned state, transformations, decisions or failure boundaries.
4. Verification: attach representative paths only after the semantic structure is clear.

The map is explanatory compression, not a code inventory. Do not mirror folders, files, classes, frameworks, tests or completed tasks. Databases, workers, adapters, validators and stores qualify only when they reveal an independently understandable responsibility or boundary. Avoid generic buckets such as Utilities, Infrastructure or Validation; name the specific purpose they serve.

For a non-trivial product, three entities is usually over-compressed. Usually produce 6–12 entities, while letting real architectural boundaries determine the count. Split a node when it hides responsibilities with materially different inputs, outputs, failure modes or reasons to change. Merge nodes that differ only by technology or file layout.

Requirements:
- stable concise ASCII ids;
- short Russian labels and descriptions when repository context is Russian, otherwise use its working language;
- purpose explains what the responsibility owns and why it exists, not merely how it is implemented;
- relations make the primary runtime, data and control flows followable;
- path is optional reference evidence and never the identity of an entity;
- operational means intended to work; planned only for an approved concept that is not implemented;
- report removals only when refreshing and the concept genuinely no longer exists;
- a renamed, moved or reimplemented concept keeps its stable entity id;
- in ordinary refresh mode, preserve valid concepts and ids; omission alone never means deletion;
- in complete replacement mode, return the full desired map because every omitted current concept will be retired;
- return the required structured output only.

Refresh mode: ${refresh ? "yes" : "no"}
Complete replacement: ${replace ? "yes — every current concept not returned will be retired; reuse stable ids for concepts that remain" : "no"}
Current semantic map:
${current}`;
}

export function reconcileReplacement(value, snapshot) {
  const returnedAreas = new Set(value.areas.map((item) => item.id));
  const returnedEntities = new Set(value.entities.map((item) => item.id));
  const returnedRelations = new Set(value.relations.map((item) => item.id));
  return {
    ...value,
    removedAreaIds: [...new Set([...(value.removedAreaIds || []), ...snapshot.areas.filter((item) => !returnedAreas.has(item.id)).map((item) => item.id)])],
    removedEntityIds: [...new Set([...(value.removedEntityIds || []), ...snapshot.entities.filter((item) => !returnedEntities.has(item.id)).map((item) => item.id)])],
    removedRelationIds: [...new Set([...(value.removedRelationIds || []), ...snapshot.relations.filter((item) => !returnedRelations.has(item.id)).map((item) => item.id)])],
  };
}

export async function runArchitect({
  root = projectRoot,
  refresh = false,
  replace = false,
  model,
  effort,
  runner = runCodexStructured,
  onProgress = () => {},
} = {}) {
  if (replace && !refresh) throw new Error("Complete replacement requires refresh mode");
  const snapshot = getSnapshot();
  const profile = model || effort ? {
    model: model || process.env.REPO_CANVAS_ARCHITECT_MODEL || "gpt-5.6-sol",
    effort: effort || process.env.REPO_CANVAS_ARCHITECT_EFFORT || "medium",
  } : undefined;
  onProgress("analyzing", "Architect читает репозиторий и строит смысловую карту");
  const result = await runner({
    role: "architect",
    cwd: root,
    prompt: architectPrompt({ snapshot, refresh, replace }),
    outputSchema: ARCHITECT_OUTPUT_SCHEMA,
    ...(profile ? { profile } : {}),
  });
  onProgress("saving", "Сохраняем новую карту, связи и области");
  const architecture = replace ? reconcileReplacement(result.value, snapshot) : result.value;
  const applied = applyArchitecture(architecture, { actor: "architect", refresh });
  return {
    provider: "codex",
    model: result.profile?.model || profile?.model,
    effort: result.profile?.effort || profile?.effort,
    threadId: result.threadId,
    projectTitle: result.value.projectTitle,
    areas: result.value.areas.length,
    entities: result.value.entities.length,
    relations: result.value.relations.length,
    events: applied.events,
    revision: applied.snapshot.revision,
  };
}

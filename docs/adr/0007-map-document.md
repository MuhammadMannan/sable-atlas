# 0007: Versioned map document

Status: provisional, 2026-12-24. The schema is finalized in Phase 2.

## Decision

- Uploaded, drawn and generated maps share one document: a map has floors, floors have layers, and layers have elements.
- An element has a common envelope (ID, transform, order, audience) and data validated by its `kind` and `kindVersion`. New features add kinds instead of growing the core schema.
- Something is visible only if its floor, layer and own audience all allow it.
- The map is separate from the **scene**, which holds token positions, door states and fog for one playthrough.
- Coordinates are map units with the origin at the top left, independent of image pixels and the grid.
- Elements reference assets by ID, never by URL or path.
- Generated maps store the generator, version, seed and parameters. Regenerating never replaces edited elements.
- Unknown optional data is kept and never sent to players. An unknown entry in `requires` opens the map read-only.

## Phase 1 subset

Phase 1 shows one static image per map. Tokens can be created, placed, moved and selected, and a token opens its linked wiki record. Token positions are saved in a scene, separate from the reusable map, and each token is its own part with its own audience.

The map document above, PixiJS, grids, drawing, layers, fog, lighting and generation aren't part of Phase 1.

## Phase 2

The first version needs image, path, text and marker elements. Terrain, barriers, lights and connectors follow as separate kinds.

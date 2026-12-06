/**
 * RTK-grade + Caveman-grade deterministic CLI & structured data compressor (compatibility facade).
 */
export { stripAnsi } from "../src/core/compression/ansi.mjs";
export { detectCompactKind, compactOutput } from "../src/core/compression/rtk.mjs";
export { loadCustomFilters, applyFilterRules } from "../src/core/compression/custom-filters.mjs";
export { compactStructuredData } from "../src/core/compression/structured.mjs";
export { stripSourceComments } from "../src/core/compression/comment-stripper.mjs";
export { encodeToon } from "../src/core/compression/toon.mjs";

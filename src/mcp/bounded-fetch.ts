// Kept as a compatibility seam for the MCP modules and their tests. The
// implementation is shared with every other outbound integration from
// src/http so timeout and body-limit fixes stay local to one module.
export {
  BoundedFetchError,
  boundedFetch,
  type BoundedFetchFailureKind,
  type BoundedFetchOptions,
  type BoundedFetchResult,
} from '../http/bounded-fetch.js';

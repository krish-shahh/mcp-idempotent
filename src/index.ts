export { IdempotentProxy, type IdempotentProxyOptions } from "./proxy.js";
export { deriveIdempotencyKey, canonicalize } from "./key.js";
export type { CachedResult, IdempotencyStore } from "./store/types.js";
export { MemoryStore, type MemoryStoreOptions } from "./store/memory.js";

// The unregistered /api/v1 paths (design 09-api-registry): hand-written routes and page paths no capability declares,
// as the architecture test's scan writes them (a template's `${…}` is `:param`). The ratchet: a path the scan finds
// must be here, and the list may not grow past CEILING. A path that moves into the registry leaves the list, and
// CEILING falls with it. The feature map reads this list to report what is built but not declared.

export const UNREGISTERED: readonly string[] = [];
export const CEILING = 0;

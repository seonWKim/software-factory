## History

- **The in-page WebSocket guard replaced only `globalThis.WebSocket`** (decision changed 2026-12-15, wi_1c9ac6d4, the Safety bullet's WebSocket sentence of 05-browser.md). Before: `socketGuard` set the guard's `prototype` to the native one and left the native prototype's `constructor` on the native socket, so a page could call `new WebSocket.prototype.constructor(url)` and open a WebSocket the policy refused; only the `Network.webSocketCreated` close remained, after the handshake had started.

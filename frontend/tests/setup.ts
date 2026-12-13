// jsdom ships a WebSocket that would really dial ws://localhost/api/ws. Without one the shared
// live client stays idle and every page falls back to the HTTP polling the tests drive with fetch
// mocks; tests of the socket itself inject their own double.
(globalThis as { WebSocket?: unknown }).WebSocket = undefined;

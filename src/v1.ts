/**
 * Legacy OpenCode 1.x entrypoint.
 *
 * OpenCode 2 requires a plain object default export; OpenCode 1 expects
 * a callable plugin. Keep them on separate entrypoints.
 */
// OpenCode 1.19.x invokes each named function export as a server hook.
// Keep server/setup attached to the callable default, not separate exports.
export { AgyPlugin as default } from "./index";

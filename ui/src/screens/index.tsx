// Each export is a screen named in `ui/manifest.json`
// (`{"module": "ui/screens.js", "export": "<name>"}`): the shell slots, loaded
// on every screen. The home screen is `mainEntry.ts` (`ui/main.js`).
export { Overlay as overlay } from "./Overlay";
export { Toolbar as toolbar } from "./Toolbar";
export { DockBadge as dock } from "./DockBadge";

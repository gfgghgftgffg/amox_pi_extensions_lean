# Maintaining Freehand

Freehand is an original extension maintained in this repository. The maintenance manifest uses manual mode and independent versioning. Freehand ships as its own Pi package with one entry point and uses Pi's host-provided libraries.

Keep Freehand on by default with both reminders off, honor selected-model exclusions, and preserve original session entries. Context edits use Pi's turn boundary and stay scoped to the active session branch. Review in `ask` mode defaults to keeping originals. Keep the native Pi UI usable without Starline.

After `npm ci` at the repository root, run the workspace checks and independent package install verification.

```sh
npm run check --workspace packages/amox-pi-freehand
npm run verify:production -- --packages amox-pi-freehand
```

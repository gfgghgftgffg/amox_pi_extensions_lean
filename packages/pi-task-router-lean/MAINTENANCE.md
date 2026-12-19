# Pi Task Router Lean maintenance

Maintain and version this extension in the amox workspace. The loopback suite uses Pi 1.7.0 as its baseline and requires a v1 Lean child-context service and an exact stable `@tintinweb/pi-subagents` pin in `0.26.x` (from `0.26.3`) or `0.27.x`. Test both lines before extending the window; do not tie compatibility to the Lean release number. Exercise a real dispatch after updating either package; discovery alone does not check the executor. Custom tool scope checks Pi capabilities at runtime.

The bundled `routing.toml` is the default configuration. Keep mock provider and model IDs in the test fixture. Run the package unit tests and the Pi loopback check when changing template scope, routing, or reload behavior.

```sh
npm test --workspace @gfgghgftgffg/pi-task-router-lean
npm run test:pi-native --workspace @gfgghgftgffg/pi-task-router-lean -- ../pi-subagents-lean
```

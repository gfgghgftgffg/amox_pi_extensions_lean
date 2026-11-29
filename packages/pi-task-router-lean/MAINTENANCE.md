# Pi Task Router Lean maintenance

Maintain and version this extension in the amox workspace. The loopback suite uses Pi 1.7.0 as its baseline and lean subagent engine 0.26.3. Custom tool scope checks Pi capabilities at runtime.

The bundled `routing.toml` is the default configuration. Keep mock provider and model IDs in the test fixture. Run the package unit tests and the Pi loopback check when changing template scope, routing, or reload behavior.

```sh
npm test --workspace @gfgghgftgffg/pi-task-router-lean
npm run test:pi-native --workspace @gfgghgftgffg/pi-task-router-lean -- ../pi-subagents-lean
```

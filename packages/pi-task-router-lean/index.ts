import { AgentSession, DefaultPackageManager, getAgentDir, parseFrontmatter, SettingsManager, VERSION } from '@earendil-works/pi-coding-agent';
import { getSupportedThinkingLevels } from '@earendil-works/pi-ai';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { installRouter } from './src/pi-native.mjs';
import { configuredToolScope } from './src/pi-native-tool-scope.mjs';

export default function (pi: ExtensionAPI) {
  function listPackages(cwd, agentDir, projectTrusted) {
    const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted });
    return new DefaultPackageManager({ cwd, agentDir, settingsManager }).listConfiguredPackages();
  }
  installRouter(pi, { getAgentDir, parseFrontmatter, getSupportedThinkingLevels, listPackages,
    configuredScope: configuredToolScope(AgentSession, VERSION) });
}

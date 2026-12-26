export { acpAdapter, acpClientPlugin } from './acp.ts';
export type { AcpClient, AcpRpcError, WatchFailure, WatchedFailure } from './acp.ts';
export {
  createClientSetup, compareSemver, githubLatestRelease, homebrewLatestVersion, homebrewUpgrade, inspectInstallSource, isUpdateAvailable,
  npmLatestVersion, npmUpgrade, parseSemver, shellCommand,
} from './client-setup.ts';
export type { ClientCommandPlan, ClientInstallSource, ClientSetup, ClientSetupController, ClientSetupHost, ClientUpdateInfo, ClientUpgradePlan } from './client-setup.ts';
export { commandLine, commandText, detectCommand } from './command.ts';
export { readTurnImages } from './images.ts';
export { quotaEnvironment } from './quota.ts';
export {
  catalogOutput, configuredContextWindow, contextWindowOption, keyedModel, keyedOptions, listModels,
  modelWindowFill, windowTokens,
} from './models.ts';
export type { CatalogCommandRunner } from './models.ts';
export { RpcFailure, startRpc, stopRpc } from './rpc.ts';
export type { RpcError, RpcPeer } from './rpc.ts';

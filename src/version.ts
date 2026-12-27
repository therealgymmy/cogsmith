import Constants from 'expo-constants';
import * as Updates from 'expo-updates';

/**
 * Version identity for bug reports: which binary + which OTA is running.
 * Shown in the UI footer so a screenshot identifies the exact build.
 */
export interface VersionIdentity {
  appVersion: string;
  otaUpdateId: string;
  runtimeVersion: string;
  gitCommit: string;
}

export function versionIdentity(): VersionIdentity {
  return {
    appVersion: Constants.expoConfig?.version ?? 'unknown',
    otaUpdateId: Updates.updateId ?? 'embedded',
    runtimeVersion: Updates.runtimeVersion ?? 'unknown',
    gitCommit: process.env.EXPO_PUBLIC_GIT_COMMIT ?? 'dev',
  };
}

export function versionLine(): string {
  const v = versionIdentity();
  return `v${v.appVersion} · ${v.gitCommit} · ota ${v.otaUpdateId.slice(0, 8)}`;
}

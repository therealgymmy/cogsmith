// Merges gitignored local.config.json (personal identifiers) over
// app.json placeholders. Committed tree never carries real identifiers.
const fs = require('fs');
const path = require('path');

module.exports = ({ config }) => {
  const localPath = path.join(__dirname, 'local.config.json');
  if (!fs.existsSync(localPath)) return config;
  const local = JSON.parse(fs.readFileSync(localPath, 'utf8'));
  const merged = { ...config };
  if ((local.bundleId || local.bundleIdentifier)) {
    merged.ios = { ...config.ios, bundleIdentifier: (local.bundleId || local.bundleIdentifier) };
    merged.android = { ...config.android, package: (local.bundleId || local.bundleIdentifier) };
  }
  if (local.buildNumber) {
    merged.ios = { ...merged.ios, buildNumber: String(local.buildNumber) };
  }
  if (local.expoOwner) merged.owner = local.expoOwner;
  if (local.slug) merged.slug = local.slug;
  if ((local.easProjectId || local.expoProjectId)) {
    merged.extra = { ...config.extra, eas: { projectId: (local.easProjectId || local.expoProjectId) } };
    merged.updates = {
      url: `https://u.expo.dev/${(local.easProjectId || local.expoProjectId)}`,
      requestHeaders: { 'expo-channel-name': local.updateChannel || 'production' },
    };
  }
  return merged;
};

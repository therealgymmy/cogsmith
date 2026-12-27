// Telemetry plugin injection: if local/telemetryPlugin.ts exists
// (builder's own implementation, gitignored), resolve the app's
// './telemetryPlugin' import to it; otherwise use the no-op stub.
const fs = require('fs');
const path = require('path');
const { getDefaultConfig } = require('expo/metro-config');

const config = getDefaultConfig(__dirname);
const localPlugin = path.join(__dirname, 'local', 'telemetryPlugin.ts');
const stubPlugin = path.join(__dirname, 'src', 'telemetryPlugin.stub.ts');

const upstreamResolveRequest = config.resolver.resolveRequest;
config.resolver.resolveRequest = (context, moduleName, platform) => {
  if (moduleName === './telemetryPlugin' || moduleName.endsWith('/telemetryPlugin')) {
    return {
      filePath: fs.existsSync(localPlugin) ? localPlugin : stubPlugin,
      type: 'sourceFile',
    };
  }
  if (upstreamResolveRequest) {
    return upstreamResolveRequest(context, moduleName, platform);
  }
  return context.resolveRequest(context, moduleName, platform);
};

module.exports = config;

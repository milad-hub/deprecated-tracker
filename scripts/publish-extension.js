const release = require('./release');

if (process.argv.includes('--build')) {
  release.prepare();
  process.exit();
}

if (!release.inCi && !process.env.VSCE_PAT) {
  release.fail('VSCE_PAT is not set. Set it for this shell: $env:VSCE_PAT = "<dev.azure.com PAT, Marketplace scope>"');
}
if (!release.inCi && !process.env.OVSX_PAT) {
  release.fail('OVSX_PAT is not set. Set it for this shell: $env:OVSX_PAT = "<open-vsx.org access token>"');
}

const { vsix } = process.argv.includes('--publish') ? release.built() : release.prepare();

release.step('Publish to the VS Code Marketplace');
const marketplaceAuth = release.inCi ? ['--oidc'] : [];
release.tool('vsce', ['publish', '--packagePath', vsix, '--skip-duplicate', ...marketplaceAuth]);

release.step('Publish to Open VSX');
release.tool('ovsx', ['publish', vsix, '--skip-duplicate']);

release.tagRelease();

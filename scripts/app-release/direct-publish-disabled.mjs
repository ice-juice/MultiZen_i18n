console.error('Direct electron-builder publishing is disabled. After Xray cross-platform acceptance, publish the exact accepted artifacts through scripts/xray-cross-platform/m6/publish/publish.py and its release workflow. See scripts/app-release/README.md.');
process.exitCode = 1;

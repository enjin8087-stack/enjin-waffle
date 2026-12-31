const { contextBridge } = require('electron');

const urlArg = process.argv.find((arg) => arg.startsWith('--singularity-engine-url='));
const engineUrl = urlArg ? urlArg.slice('--singularity-engine-url='.length) : '';

contextBridge.exposeInMainWorld('SINGULARITY_DESKTOP', {
  isDesktop: true,
  engineUrl
});

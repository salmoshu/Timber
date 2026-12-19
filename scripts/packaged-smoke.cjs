// Load the installer resources in an isolated Electron profile. Never check for a real update.
const assert = require('node:assert/strict')
const path = require('node:path')

module.exports = function usePackagedResources(folder) {
  const { app, ipcMain } = require('electron')
  const resources = path.join(folder, 'resources')
  const root = path.join(resources, 'app.asar')
  const version = require(path.join(root, 'package.json')).version
  assert.equal(version, require('../package.json').version, 'The package belongs to another version')
  Object.defineProperty(process, 'resourcesPath', { configurable: true, value: resources })
  Object.defineProperty(app, 'isPackaged', { configurable: true, value: true })
  app.getAppPath = () => root
  app.getVersion = () => version
  process.argv = [process.execPath]
  ipcMain.on('update-set-prefs', (_event, prefs) => {
    prefs.autoCheck = false
    prefs.autoDownload = false
  })
}

// Windows integration test. Run gen:icon, then pass electron-builder's makensis.exe.
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

if (process.platform !== 'win32') {
  console.log('Skipping Windows shortcut upgrade test')
} else if (!process.versions.electron || process.env.ELECTRON_RUN_AS_NODE) {
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const result = spawnSync(require('electron'), [__filename, ...process.argv.slice(2)], {
    env, stdio: 'inherit', windowsHide: true, timeout: 60_000
  })
  if (result.error) console.error(result.error)
  process.exitCode = result.status ?? 1
} else {
  const { app, shell } = require('electron')
  const { createHash } = require('node:crypto')
  const makensis = process.argv[2]
  const build = path.resolve(__dirname, '../build')
  const tempRoot = fs.realpathSync(os.tmpdir())
  const fixture = fs.mkdtempSync(path.join(tempRoot, 'timber-shell-icon-'))
  const appId = 'com.winchell.timber'

  function run(file, args = []) {
    const result = spawnSync(file, args, { encoding: 'utf8', windowsHide: true, timeout: 20_000 })
    assert.equal(result.status, 0, result.error?.message ?? result.stderr + result.stdout)
  }

  // The generated NSIS script is written in UTF-8, including the repository path.
  const nsi = (value) => value.replace(/[$"]/g, char => char === '$' ? '$$' : '$\\"')
  app.whenReady().then(() => {
    assert.ok(makensis, 'Pass the path to makensis.exe')
    const manifest = fs.readFileSync(path.join(build, '.generated/app-icon.nsh'), 'utf8')
    const [, iconFile] = /^!define TIMBER_APP_ICON_NAME "(app-icon-[a-f0-9]{16}\.ico)"/.exec(manifest) ?? []
    assert.ok(iconFile, 'Expected icon name in installer manifest')
    const icon = fs.readFileSync(path.join(build, '.generated/windows-icons', iconFile))
    assert.equal(iconFile, 'app-icon-' + createHash('sha256').update(icon).digest('hex').slice(0, 16) + '.ico')
    assert.equal(icon.readUInt16LE(2), 1, 'Expected native Windows icon')
    assert.ok(icon.readUInt16LE(4) >= 8, 'Expected icons for multiple DPIs')

    const installed = path.join(fixture, 'Installed Timber')
    const icons = path.join(installed, 'resources/icons')
    const links = path.join(fixture, 'shortcuts')
    fs.mkdirSync(icons, { recursive: true })
    fs.mkdirSync(links)
    const timber = path.join(installed, 'Timber.exe')
    const other = path.join(fixture, 'other.exe')
    const newIcon = path.join(icons, iconFile)
    fs.writeFileSync(timber, 'fixture target, never executed')
    fs.writeFileSync(other, 'unrelated fixture target, never executed')
    fs.writeFileSync(newIcon, icon)
    const desktop = path.join(links, 'Timber - desktop.lnk')
    const pin = path.join(links, 'Renamed taskbar pin.lnk')
    const unrelated = path.join(links, 'Timber.lnk')
    for (const link of [desktop, pin, unrelated]) {
      const target = link === unrelated ? other : timber
      assert.ok(shell.writeShortcutLink(link, {
        target, icon: target, iconIndex: 0, appUserModelId: appId,
        args: '"a document.md" --from-shell', description: 'keep this description', cwd: fixture,
      }))
    }
    const before = shell.readShortcutLink(desktop)
    const oldBytes = fs.readFileSync(unrelated)
    const installer = path.join(fixture, 'refresh-fixture.exe')
    const input = path.join(fixture, 'fixture.nsi')
    // Exercise the real installer helper against temp links, not the real Desktop or taskbar.
    fs.writeFileSync(input, '\ufeff' + `Unicode true
RequestExecutionLevel user
SilentInstall silent
Name "Timber shortcut fixture"
OutFile "${nsi(installer)}"
!define BUILD_RESOURCES_DIR "${nsi(build)}"
!define PRODUCT_FILENAME "Timber"
!include "${nsi(path.join(build, "refresh-icons.nsh"))}"
Section
  StrCpy $INSTDIR "${nsi(installed)}"
  !insertmacro TimberRefreshIconDirectory "${nsi(links)}"
SectionEnd
`)
    run(makensis, ['/V2', input])
    run(installer)
    for (const link of [desktop, pin]) {
      assert.deepEqual(shell.readShortcutLink(link), { ...before, icon: newIcon, iconIndex: 0 })
    }
    assert.deepEqual(fs.readFileSync(unrelated), oldBytes)
    const updated = fs.statSync(desktop).mtimeMs
    run(installer)
    assert.equal(fs.statSync(desktop).mtimeMs, updated, 'Reinstall must not rewrite an already current shortcut')
    assert.equal(fs.readdirSync(links).length, 3)
    console.log('Windows shortcut refresh passed; AppID, target, arguments and unrelated links preserved.')
  }).then(() => {
    if (path.dirname(fixture) === tempRoot && path.basename(fixture).startsWith('timber-shell-icon-') &&
        fs.realpathSync(fixture) === fixture) fs.rmSync(fixture, { recursive: true, force: true })
    app.exit(0)
  }).catch(error => {
    console.error(error)
    console.error('Isolated fixture retained at', fixture)
    app.exit(1)
  })
}

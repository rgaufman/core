import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'

const script = resolve('scripts/bin/sp-hub-light')
const STOCK = '700a7a76-2105-4f46-b1b4-c9f3c791c440'
const OLD = '11111111-2222-3333-4444-555555555555'
const PROFILE = `[connection]\nid=home\nuuid=${OLD}\ntype=wifi\n\n[wifi-security]\npsk=hunter2-secret\n`

let root: string
let file: string

const stub = (name: string, body: string) => {
  writeFileSync(join(root, 'bin', name), `#!/bin/bash\n${body}\n`)
  chmodSync(join(root, 'bin', name), 0o755)
}
const status = (podVersion: string, right = 0) =>
  writeFileSync(join(root, 'status'), JSON.stringify({ leftSide: { targetLevel: 0 }, rightSide: { targetLevel: right }, podVersion }))
const run = (...args: string[]) => spawnSync('/bin/bash', [script, ...args], {
  encoding: 'utf8',
  env: {
    ...process.env, ROOT: root, PATH: `${join(root, 'bin')}:/usr/bin:/bin`,
    SP_HUB_LIGHT_STATE: join(root, 'state'), SP_HUB_LIGHT_PROFILES: join(root, 'profiles'),
    SP_HUB_LIGHT_WAIT: '1', SP_HUB_LIGHT_EUID: '0',
  },
})
const calls = () => existsSync(join(root, 'calls')) ? readFileSync(join(root, 'calls'), 'utf8') : ''
const active = () => readFileSync(join(root, 'active'), 'utf8').trim()

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'sleepypod-hub-light-'))
  for (const dir of ['bin', 'profiles']) mkdirSync(join(root, dir))
  file = join(root, 'profiles', 'home.nmconnection')
  writeFileSync(file, PROFILE, { mode: 0o600 })
  writeFileSync(join(root, 'active'), OLD)
  status('J00')
  // "up" succeeds only for an ID some profile file has, as NetworkManager would.
  stub('nmcli', `echo "nmcli $*" >> "$ROOT/calls"
case "$*" in
  *"show --active") echo "$(cat "$ROOT/active"):802-11-wireless"; echo "aaaa:loopback" ;;
  "connection up uuid "*)
    if [ -f "$ROOT/wifi-fails" ] && [ "$4" = ${STOCK} ]; then echo none > "$ROOT/active"; exit 4; fi
    grep -qx "uuid=$4" "$ROOT"/profiles/* && echo "$4" > "$ROOT/active" ;;
esac`)
  stub('curl', 'cat "$ROOT/status"')
  stub('ip', 'echo "default via 192.0.2.1"')
  stub('systemctl', 'echo "systemctl $*" >> "$ROOT/calls"')
  // Runs the detached step straight away, as systemd would.
  stub('systemd-run', 'echo "systemd-run $*" >> "$ROOT/calls"; shift 2; /bin/bash "$@" >> "$ROOT/detached" 2>&1 || true')
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

it('changes only the ID, keeps the file private, and can undo it', () => {
  const applied = run()
  expect(applied.status, applied.stderr).toBe(0)
  expect(readFileSync(file, 'utf8')).toBe(PROFILE.replace(OLD, STOCK))
  expect(statSync(file).mode & 0o777).toBe(0o600)
  expect(statSync(join(root, 'state', 'profile')).mode & 0o777).toBe(0o600)
  expect(active()).toBe(STOCK)
  expect(calls()).toContain('systemctl restart capybara')
  expect(run('status').stdout).toContain('has the stock ID')

  expect(run('undo').status).toBe(0)
  expect(readFileSync(file, 'utf8')).toBe(PROFILE)
  expect(active()).toBe(OLD)
  expect(existsSync(join(root, 'state', 'profile'))).toBe(false)
})

it('restores the old profile and connection when Wi-Fi does not come back', () => {
  writeFileSync(join(root, 'wifi-fails'), '')
  run()
  expect(readFileSync(file, 'utf8')).toBe(PROFILE)
  expect(active()).toBe(OLD)
  expect(calls()).not.toContain('capybara')
  expect(readFileSync(join(root, 'detached'), 'utf8')).toContain('restoring the old profile')
})

it.each([
  ['another pod model', () => status('H00'), 'only for a Pod 5'],
  ['a side that is on', () => status('J00', 20), 'turn both sides off'],
  ['an app that is not answering', () => stub('curl', 'exit 7'), 'not answering'],
  ['a profile it cannot find', () => rmSync(file), 'could not find one file'],
  ['a second profile holding the stock ID', () => writeFileSync(join(root, 'profiles', 'other'), `uuid=${STOCK}\n`), 'already has the stock ID'],
])('changes nothing with %s', (_name, arrange, message) => {
  arrange()
  const result = run()
  expect(result.status).toBe(1)
  expect(result.stderr).toContain(message)
  expect(calls()).not.toContain('systemd-run')
  expect(existsSync(join(root, 'state'))).toBe(false)
})

it('does nothing when the ID is already right', () => {
  writeFileSync(join(root, 'active'), STOCK)
  expect(run().stdout).toContain('Already applied')
  expect(calls()).not.toContain('systemd-run')
})

it('never prints the Wi-Fi password', () => {
  const output = [run(), run('status'), run('undo')].map(r => r.stdout + r.stderr).join('') + readFileSync(join(root, 'detached'), 'utf8')
  expect(output).not.toContain('hunter2')
})

// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const installer = readFileSync(resolve('scripts/install'), 'utf8')
const helpers = resolve('scripts/lib/offline-helpers')

const between = (start: string, end: string) => {
  const from = installer.indexOf(start)
  const to = installer.indexOf(end, from)
  expect(from).toBeGreaterThan(-1)
  expect(to).toBeGreaterThan(from)
  return installer.slice(from, to)
}

let root: string

const path = (...parts: string[]) => join(root, ...parts)

function write(file: string, body = '') {
  mkdirSync(dirname(path(file)), { recursive: true })
  writeFileSync(path(file), body)
}

function stub(file: string, body: string) {
  write(file, `#!/bin/bash\n${body}\n`)
  chmodSync(path(file), 0o755)
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'sleepypod-offline-'))
  write('code/package.json', '{ "packageManager": "pnpm@10.34.9" }')
  write('code/pnpm-lock.yaml', 'packages:\n\n  better-sqlite3@12.11.1:\n')
  write('code/.next/standalone/server.js')
  write('code/modules/calibrator/pyproject.toml')
  write('code/modules/calibrator/uv.lock')
  mkdirSync(path('store'))
  mkdirSync(path('uv', 'uv-cache'), { recursive: true })
  write('prebuilds/better-sqlite3-v12.11.1-node-v137-linux-arm64.tar.gz')
  stub('local/bin/node', 'if [ "$1" = -v ]; then echo v24.22.1; else echo 137; fi')
  stub('local/bin/pnpm', `echo "$*" >> "${root}/pnpm.log"; [ "$1" = --version ] && { echo 10.34.9; exit 0; }; [ ! -f "${root}/store-incomplete" ]`)
  stub('local/bin/uv', `echo "$*" >> "${root}/uv.log"; [ ! -f "${root}/cache-incomplete" ]`)
  stub('local/bin/uname', 'echo aarch64')
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function preflight(store = path('store'), prebuilds = path('prebuilds')) {
  const version = between('node_version_is_supported()', 'CURRENT_NODE_VERSION=')
  return spawnSync('bash', ['-c', `set -euo pipefail
NODE_WANTED=24
${version}
INSTALL_DIR="${path('code')}"
source "${helpers}"
offline_preflight "$INSTALL_DIR" "$1" "$2"`, 'bash', store, prebuilds], {
    encoding: 'utf8',
    env: { ...process.env, PATH: '/usr/bin:/bin', OFFLINE_BIN: path('local', 'bin'), OFFLINE_PREFIX: path('local'), OFFLINE_UV_ROOT: path('uv') },
  })
}

describe('install --offline preflight', () => {
  it('passes with everything staged, trying both installs offline and leaving no scratch files', () => {
    const result = preflight()
    expect(result.status, result.stderr).toBe(0)
    expect(readFileSync(path('pnpm.log'), 'utf8')).toContain(`--offline --store-dir ${path('store')}`)
    expect(readFileSync(path('uv.log'), 'utf8')).toContain('sync --frozen --offline')
    expect(readdirSync(root).filter(name => name.includes('.check.'))).toEqual([])
  })

  it.each([
    ['the pre-built app', () => rmSync(path('code', '.next'), { recursive: true }), '.next/standalone/server.js'],
    ['Node.js', () => rmSync(path('local', 'bin', 'node')), 'a supported Node.js'],
    ['pnpm', () => rmSync(path('local', 'bin', 'pnpm')), 'pnpm 10.34.9 at'],
    ['the pinned pnpm version', () => stub('local/bin/pnpm', 'echo 10.0.0'), 'found: 10.0.0'],
    ['uv', () => rmSync(path('local', 'bin', 'uv')), 'uv on the PATH'],
    ['the uv cache', () => rmSync(path('uv', 'uv-cache'), { recursive: true }), 'the filled uv cache'],
    ['the SQLite binary', () => rmSync(path('prebuilds'), { recursive: true }), 'better-sqlite3-v12.11.1-node-v137-linux-arm64.tar.gz'],
    ['a package in the store', () => write('store-incomplete'), 'packages in the pnpm store'],
    ['a wheel in the cache', () => write('cache-incomplete'), 'wheels for module calibrator'],
    ['a tool the installer would unlink', () => {
      rmSync(path('local', 'bin', 'node'))
      stub('elsewhere/node', 'echo v24.22.1')
      symlinkSync(path('elsewhere', 'node'), path('local', 'bin', 'node'))
    }, 'a supported Node.js'],
  ])('names %s when it is missing', (_name, arrange, message) => {
    arrange()
    const result = preflight()
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Nothing was changed')
    expect(result.stderr).toContain(message)
  })

  it('asks for both directories', () => {
    const result = preflight('', '')
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('--store-dir <absolute path')
    expect(result.stderr).toContain('--prebuilds-dir <absolute path')
    expect(existsSync(path('uv.log'))).toBe(false)
  })
})

describe('install --offline wiring', () => {
  it('runs the preflight before the first step that changes the Pod', () => {
    const call = installer.indexOf('offline_preflight "$INSTALL_DIR"')
    expect(call).toBeGreaterThan(-1)
    expect(call).toBeLessThan(installer.indexOf('\npreflight_free_sleep_conflict\n'))
  })

  const network = () => between('# Handle WAN connectivity', '# Check disk space')
  const check = (offline: boolean) => spawnSync('bash', ['-c', `set -euo pipefail
OFFLINE=${offline}
curl() { return 1; }
wan_is_blocked() { return 1; }
${network()}`], { encoding: 'utf8' })

  it('skips the GitHub check only with --offline', () => {
    expect(check(true).status).toBe(0)
    expect(check(false).stderr).toContain('Cannot reach GitHub')
  })

  it.each([
    ['', 'install --frozen-lockfile --prod\n'],
    ['--offline --store-dir /s', 'install --frozen-lockfile --prod --offline --store-dir /s\n'],
  ])('passes pnpm the flags %j', (flags, expected) => {
    const line = /^CI=true pnpm install --frozen-lockfile --prod.*$/m.exec(installer)?.[0]
    const result = spawnSync('bash', ['-c', `set -u\nPNPM_OFFLINE_ARGS=(${flags})\npnpm() { echo "$*"; }\n${line}`], { encoding: 'utf8' })
    expect(result.stdout).toBe(expected)
  })
})

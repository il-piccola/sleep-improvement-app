#!/usr/bin/env node
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { isAbsolute } from 'node:path'
import { currentSnapshot } from './display.mjs'
import { archiveTar } from './tar.mjs'

try {
  const request = process.env.SSH_ORIGINAL_COMMAND ?? ''
  const root = process.argv[2] ?? ''
  if (request !== 'display-snapshot' || !isAbsolute(root) || process.argv.length !== 3) {
    throw new Error('request-refused')
  }
  const snapshot = await currentSnapshot(root)
  await pipeline(Readable.from(archiveTar(snapshot)), process.stdout)
} catch {
  process.exitCode = 1
}

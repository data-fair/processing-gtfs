import type { AxiosInstance } from 'axios'
import type { LogFunctions } from '@data-fair/lib-common-types/processings.js'
import path from 'node:path'
import fs from 'fs-extra'
import { fetchFile, type SourceCredentials } from './fetch.ts'
import { runCommand } from './spawn-process.ts'

export const displayBytes = (size: number) => {
  const units = [[1, 'bytes'], [1e3, 'kB'], [1e6, 'MB'], [1e9, 'GB'], [1e12, 'TB']] as const
  const abs = Math.abs(size)
  if (abs === 0) return '0 bytes'
  for (let i = units.length - 1; i >= 0; i--) {
    if (abs >= units[i][0]) return (abs / units[i][0]).toLocaleString('en-US', { maximumFractionDigits: 1 }) + ' ' + units[i][1]
  }
  return `${abs} bytes`
}

/**
 * Download the source archive (HTTP, HTTPS, FTP, FTPS or SFTP) into tmpDir.
 * Returns the path of the downloaded zip, without extracting it.
 */
export const fetchZip = async (
  rawUrl: string,
  credentials: SourceCredentials,
  tmpDir: string,
  axios: AxiosInstance,
  log: LogFunctions
): Promise<string> => {
  const url = new URL(rawUrl)
  await log.step('Downloading the GTFS archive')
  await log.info(`Source: ${url.origin}${url.pathname}`)
  if (url.protocol === 'ftp:') {
    await log.warning('Plain FTP: credentials travel unencrypted, prefer FTPS or SFTP when possible.')
  }

  const zipPath = path.join(tmpDir, 'gtfs.zip')
  await fs.ensureDir(tmpDir)
  await fetchFile(url, credentials, zipPath, axios)

  // flush to disk before handing the file to another process: on NFS the data may
  // still be in flight, and unzip then reads a truncated archive
  const fd = await fs.open(zipPath, 'r')
  await fs.fsync(fd)
  await fs.close(fd)

  const { size } = await fs.stat(zipPath)
  await log.info(`Archive downloaded (${displayBytes(size)})`)
  return zipPath
}

/**
 * unzip restores the symbolic links stored in an archive: a "stops.txt" link to any
 * file of the worker would be read and published as GTFS data. Remove them.
 */
export const removeSymlinks = async (dir: string): Promise<void> => {
  for (const f of await fs.readdir(dir)) {
    if ((await fs.lstat(path.join(dir, f))).isSymbolicLink()) await fs.remove(path.join(dir, f))
  }
}

/**
 * Extract the archive into a flat directory holding the GTFS .txt files.
 */
export const extractZip = async (zipPath: string, tmpDir: string, log: LogFunctions): Promise<string> => {
  const gtfsDir = path.join(tmpDir, 'gtfs')
  await fs.ensureDir(gtfsDir)
  // -j flattens: some feeds nest their .txt files in a folder inside the archive
  await runCommand('unzip', ['-o', '-j', zipPath, '-d', gtfsDir])
  await removeSymlinks(gtfsDir)

  const files = (await fs.readdir(gtfsDir)).filter(f => f.endsWith('.txt'))
  if (!files.length) throw new Error('The archive contains no GTFS file (.txt).')
  await log.info(`${files.length} GTFS files extracted: ${files.sort().join(', ')}`)
  return gtfsDir
}

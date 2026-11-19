import type { AxiosInstance } from 'axios'
import type { LogFunctions } from '@data-fair/lib-common-types/processings.js'
import path from 'node:path'
import util from 'node:util'
import fs from 'fs-extra'
import FormData from 'form-data'
import { REFRESHABLE_PROPS, RESOURCE_LOG_NAMES, RESOURCE_TITLES, type ResourceKey, type SchemaProperty } from './schemas.ts'
import { displayBytes } from './download.ts'
import { dfRetry, errorData, errorStatus } from './retry.ts'
import type { PartOf } from './fragments.ts'

export interface DatasetRef {
  key: ResourceKey
  id: string
  title: string
}

export const REALTIME_ATTACHMENT_NAME = 'gtfs-rt.protobuf'

/** Axios hides the reason given by data-fair inside response.data; JSON.stringify(err) drops it. */
export const describeError = (err: any) => {
  const detail = errorData(err)
  const body = typeof detail === 'string' ? detail : detail ? JSON.stringify(detail) : ''
  return body ? `${err.message}: ${body}` : err.message
}

/**
 * POST a multipart form. `buildForm` is called on every attempt: the file streams it
 * holds can only be read once.
 */
const sendForm = async (axios: AxiosInstance, url: string, buildForm: () => FormData, log: LogFunctions, creates = false) => {
  return await dfRetry(async () => {
    const formData = buildForm()
    const getLength = util.promisify(formData.getLength).bind(formData)
    const contentLength = await getLength()
    await log.info(`Sending ${displayBytes(contentLength)}`)
    return await axios({
      method: 'post',
      url,
      data: formData,
      maxContentLength: Infinity,
      maxBodyLength: Infinity,
      headers: { ...formData.getHeaders(), 'content-length': contentLength }
    })
  }, log, { label: `POST ${url}`, creates })
}

/** The metadata dataset stands for the whole GTFS: it keeps the base title, the others are suffixed by their role. */
export const datasetTitle = (baseTitle: string, key: ResourceKey) =>
  key === 'metadata' ? baseTitle : `${baseTitle} - ${RESOURCE_TITLES[key]}`

export const createMetadataDataset = async (axios: AxiosInstance, title: string, log: LogFunctions): Promise<DatasetRef> => {
  // license, description and origin are deliberately left alone: they belong to whoever
  // publishes the data, and overwriting them on every run silently destroys their work
  const dataset = (await dfRetry(() => axios.post('api/v1/datasets', { title, isMetaOnly: true }), log, { label: 'POST api/v1/datasets', creates: true })).data
  await log.info(`Dataset created: ${dataset.title} (${dataset.id})`)
  return { key: 'metadata', id: dataset.id, title: dataset.title }
}

export const createDataDataset = async (
  axios: AxiosInstance,
  key: ResourceKey,
  title: string,
  filePath: string,
  schema: SchemaProperty[],
  log: LogFunctions,
  partOf?: PartOf
): Promise<DatasetRef> => {
  const buildForm = () => {
    const formData = new FormData()
    formData.append('title', title)
    formData.append('schema', JSON.stringify(schema))
    // a multipart body carries object properties as JSON strings
    if (partOf) formData.append('partOf', JSON.stringify(partOf))
    formData.append('file', fs.createReadStream(filePath), { filename: path.basename(filePath) })
    return formData
  }
  const dataset = (await sendForm(axios, 'api/v1/datasets', buildForm, log, true)).data
  await log.info(`Dataset created: ${dataset.title} (${dataset.id})`)
  return { key, id: dataset.id, title: dataset.title }
}

export const assertDatasetExists = async (axios: AxiosInstance, ref: DatasetRef) => {
  try {
    return (await axios.get(`api/v1/datasets/${ref.id}`)).data
  } catch (err: any) {
    if (errorStatus(err) === 404) {
      throw new Error(`The ${RESOURCE_LOG_NAMES[ref.key]} dataset was not found (id="${ref.id}"). Fix the configuration: it is not recreated automatically, so as not to produce a duplicate.`)
    }
    throw new Error(describeError(err))
  }
}

/**
 * Refresh only the properties data-fair treats as innocuous. Types, concepts and any
 * x-transform patch applied by hand on the dataset are left as they are: replacing the
 * whole schema would wipe them without a word.
 *
 * Done before pushing the file so the patch never races with an in-flight draft.
 */
export const refreshSchemaLabels = async (
  axios: AxiosInstance,
  ref: DatasetRef,
  wanted: SchemaProperty[],
  live: any,
  log: LogFunctions
) => {
  const liveSchema: SchemaProperty[] = (live.schema ?? []).filter((p: any) => !p['x-calculated'])
  const wantedByKey = new Map(wanted.map(p => [p.key, p]))
  let changed = false

  const merged = liveSchema.map((property: any) => {
    const target = wantedByKey.get(property.key)
    if (!target) return property
    const next = { ...property }
    for (const prop of REFRESHABLE_PROPS) {
      const value = (target as any)[prop]
      if (value === undefined) continue
      if (JSON.stringify(next[prop]) !== JSON.stringify(value)) {
        next[prop] = value
        changed = true
      }
    }
    return next
  })

  if (!changed) return
  await log.info(`Refreshing the column labels of "${ref.title}"`)
  try {
    await dfRetry(() => axios.patch(`api/v1/datasets/${ref.id}`, { schema: merged }), log, { label: `PATCH api/v1/datasets/${ref.id}` })
  } catch (err: any) {
    throw new Error(`Failed to refresh the schema of "${ref.title}": ${describeError(err)}`)
  }
}

export const uploadData = async (axios: AxiosInstance, ref: DatasetRef, filePath: string, log: LogFunctions) => {
  await log.info(`Updating "${ref.title}"`)
  const buildForm = () => {
    const formData = new FormData()
    formData.append('file', fs.createReadStream(filePath), { filename: path.basename(filePath) })
    return formData
  }
  try {
    await sendForm(axios, `api/v1/datasets/${ref.id}`, buildForm, log)
  } catch (err: any) {
    throw new Error(`Failed to send the data to "${ref.title}": ${describeError(err)}`)
  }
}

export const uploadAttachments = async (axios: AxiosInstance, ref: DatasetRef, files: string[], log: LogFunctions) => {
  for (const filePath of files) {
    const name = path.basename(filePath)
    await log.info(`Uploading the attachment ${name}`)
    try {
      const buildForm = () => {
        const formData = new FormData()
        formData.append('attachment', fs.createReadStream(filePath), { filename: name })
        return formData
      }
      const response = await sendForm(axios, `api/v1/datasets/${ref.id}/metadata-attachments`, buildForm, log)

      const dataset = (await axios.get(`api/v1/datasets/${ref.id}`)).data
      const attachments = dataset.attachments ?? []
      const index = attachments.findIndex((a: any) => a.name === response.data.name)
      const previous = index >= 0 ? attachments.splice(index, 1).pop() : {}
      attachments.push({
        ...previous,
        type: 'file',
        name: response.data.name,
        size: response.data.size,
        mimetype: response.data.mimetype,
        updatedAt: response.data.updatedAt,
        // keep a title the user set on the dataset page
        title: previous.title || name
      })
      await dfRetry(() => axios.patch(`api/v1/datasets/${ref.id}`, { attachments }), log, { label: `PATCH api/v1/datasets/${ref.id}` })
    } catch (err: any) {
      throw new Error(`Failed to upload the attachment ${name}: ${describeError(err)}`)
    }
  }
}

/**
 * Declare the GTFS-RT feed as a remote metadata attachment: the URL is kept server-side
 * by data-fair (in the attachment targets) and the content is proxied on download, so
 * browser clients face neither CORS nor the raw feed URL.
 */
export const uploadRealtimeAttachment = async (axios: AxiosInstance, ref: DatasetRef, url: string, log: LogFunctions) => {
  const name = REALTIME_ATTACHMENT_NAME
  await log.info(`Declaring the realtime feed ${url} as the remote attachment ${name}`)
  try {
    const dataset = (await axios.get(`api/v1/datasets/${ref.id}`)).data
    const attachments = dataset.attachments ?? []
    const index = attachments.findIndex((a: any) => a.name === name)
    const previous = index >= 0 ? attachments.splice(index, 1).pop() : {}
    attachments.push({
      ...previous,
      type: 'remoteFile',
      name,
      targetUrl: url,
      title: previous.title || 'Flux GTFS-RT (VehiclePositions)'
    })
    await dfRetry(() => axios.patch(`api/v1/datasets/${ref.id}`, { attachments }), log, { label: `PATCH api/v1/datasets/${ref.id}` })
  } catch (err: any) {
    throw new Error(`Failed to declare the remote attachment ${name}: ${describeError(err)}`)
  }
}

/**
 * Point every produced dataset at its siblings.
 *
 * The title stored in a link is a snapshot: it does not follow a rename, a move to the
 * trash or a deletion, and data-fair says nothing. Rewriting the family links on every
 * run keeps them honest. Links the user added towards other datasets are preserved.
 *
 * `grouped`: ids of the metadata dataset and of its fragments. The parent's page
 * already lists its fragments and a fragment's page leads back to it, so links between
 * two members of the group would only repeat that: they are dropped. A member left out
 * of the group (its attachment was refused) keeps its links, and the group links to it.
 */
export const syncRelatedDatasets = async (axios: AxiosInstance, refs: DatasetRef[], log: LogFunctions, grouped: Set<string> = new Set()) => {
  if (refs.length < 2) return
  const familyIds = new Set(refs.map(r => r.id))
  for (const ref of refs) {
    const siblings = refs
      .filter(r => r.id !== ref.id && !(grouped.has(ref.id) && grouped.has(r.id)))
      .map(r => ({ id: r.id, title: r.title }))
    try {
      const dataset = (await axios.get(`api/v1/datasets/${ref.id}`)).data
      const foreign = (dataset.relatedDatasets ?? []).filter((r: any) => !familyIds.has(r.id))
      const related = [...foreign, ...siblings]
      const current = dataset.relatedDatasets ?? []
      if (JSON.stringify(current) === JSON.stringify(related)) continue
      await dfRetry(() => axios.patch(`api/v1/datasets/${ref.id}`, { relatedDatasets: related }), log, { label: `PATCH api/v1/datasets/${ref.id}` })
    } catch (err: any) {
      throw new Error(`Failed to update the related datasets of "${ref.title}": ${describeError(err)}`)
    }
  }
  await log.info(`Related datasets updated on ${refs.length} datasets`)
}

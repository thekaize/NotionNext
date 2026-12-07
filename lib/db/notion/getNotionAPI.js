import { NotionAPI as NotionLibrary } from 'notion-client'
import BLOG from '@/blog.config'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { getBuildSessionPath } from '@/lib/cache/build_session'
import { RateLimiter } from './RateLimiter'
import {
  getNotionBuildRateMaxPerMinute,
  getNotionBuildRateMinIntervalMs,
  logBuildEnvSummary
} from '@/lib/build/buildEnv'

const useRateLimiter = process.env.BUILD_MODE || process.env.EXPORT
const lockFilePath = useRateLimiter ? getBuildSessionPath('notion-api.lock') : undefined
if (lockFilePath) mkdirSync(dirname(lockFilePath), { recursive: true })
const rateLimiter = new RateLimiter(
  getNotionBuildRateMaxPerMinute(),
  lockFilePath,
  getNotionBuildRateMinIntervalMs()
)
if (useRateLimiter) logBuildEnvSummary()

const globalStore = { notion: null, inflight: new Map() }

function getRawNotion() {
  if (!globalStore.notion) {
    globalStore.notion = new NotionLibrary({
      apiBaseUrl: BLOG.API_BASE_URL || 'https://www.notion.so/api/v3',
      activeUser: BLOG.NOTION_ACTIVE_USER || null,
      authToken: BLOG.NOTION_TOKEN_V2 || null,
      userTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      ofetchOptions: {
        headers: {
          'User-Agent': 'NotionNext (+https://github.com/NotionNext/NotionNext)'
        }
      },
      kyOptions: {
        mode: 'cors',
        hooks: {
          beforeRequest: [
            (request) => {
              const url = request.url.toString()
              if (url.includes('/api/v3/syncRecordValues')) {
                return new Request(
                  url.replace('/api/v3/syncRecordValues', '/api/v3/syncRecordValuesMain'),
                  request
                )
              }
              return request
            }
          ]
        }
      }
    })
  }
  return globalStore.notion
}

async function callNotion(methodName, ...args) {
  const notion = getRawNotion()
  const original = notion[methodName]
  if (typeof original !== 'function') throw new Error(`${methodName} is not a function`)

  const key = `${methodName}-${JSON.stringify(args)}`
  if (globalStore.inflight.has(key)) return globalStore.inflight.get(key)

  const execute = () => original.apply(notion, args)
  const promise = useRateLimiter
    ? rateLimiter.enqueue(methodName, (signal) => {
      const options = args[1] || {}
      const source = methodName === 'getPage' ? options.ofetchOptions : options
      const requestOptions = {
        ...source,
        retry: 0,
        signal: source?.signal ? AbortSignal.any([signal, source.signal]) : signal
      }
      return methodName === 'getPage'
        ? original.call(notion, args[0], { ...options, ofetchOptions: requestOptions })
        : original.call(notion, args[0], requestOptions)
    })
    : Promise.resolve().then(execute)

  globalStore.inflight.set(key, promise)
  promise.catch(() => {}).finally(() => globalStore.inflight.delete(key))
  return promise
}

export const notionAPI = {
  getPage: (...args) => callNotion('getPage', ...args),
  getBlocks: (...args) => callNotion('getBlocks', ...args),
  getSignedFileUrls: (...args) => callNotion('getSignedFileUrls', ...args),
  getUsers: (...args) => callNotion('getUsers', ...args),
  __call: callNotion
}

export default notionAPI

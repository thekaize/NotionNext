import { closeSync, fstatSync, openSync, statSync, unlinkSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { performance } from 'node:perf_hooks'

const LOCK_WAIT_MS = 25_000
const REQUEST_MS = 25_000

export class RateLimiter {
  private tail: Promise<unknown> = Promise.resolve()
  private starts: number[] = []
  private lastStart = -Infinity

  constructor(
    private maxRequestsPerMinute = 200,
    private lockFilePath?: string,
    private minIntervalMs = 300
  ) {}

  private async acquire(signal: AbortSignal) {
    if (!this.lockFilePath) return () => {}
    const file = this.lockFilePath
    while (true) {
      signal.throwIfAborted()
      try {
        const fd = openSync(file, 'wx')
        return () => {
          try {
            const acquired = fstatSync(fd)
            const current = statSync(file)
            if (acquired.ino === current.ino && acquired.dev === current.dev) unlinkSync(file)
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
              console.warn('[NotionBuild] lock cleanup failed', (error as NodeJS.ErrnoException).code)
            }
          } finally {
            closeSync(fd)
          }
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        await sleep(100, undefined, { signal })
      }
    }
  }

  enqueue<T>(method: string, request: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const queuedAt = performance.now()
    const deadline = AbortSignal.timeout(LOCK_WAIT_MS)
    const job = this.tail.then(async () => {
      let release: (() => void) | undefined
      try {
        const now = performance.now()
        this.starts = this.starts.filter(start => now - start < 60_000)
        const rateDelay = this.starts.length >= this.maxRequestsPerMinute
          ? this.starts[0] + 60_000 - now : 0
        if (rateDelay > LOCK_WAIT_MS) throw new Error('Notion rate window exceeds queue deadline')
        await sleep(Math.max(0, this.minIntervalMs - (now - this.lastStart), rateDelay), undefined, { signal: deadline })
        release = await this.acquire(deadline)
      } catch (error) {
        console.warn(`[NotionBuild] queue/lock failed method=${method} ms=${Math.round(performance.now() - queuedAt)}`)
        throw error
      }
      const started = performance.now()
      this.lastStart = started
      this.starts.push(started)
      console.log(`[NotionBuild] start method=${method} queueMs=${Math.round(started - queuedAt)}`)
      const controller = new AbortController()
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            const error = new Error('Notion operation timed out')
            controller.abort(error)
            reject(error)
          }, REQUEST_MS)
        })
        const result = await Promise.race([request(controller.signal), timeout])
        console.log(`[NotionBuild] done method=${method} ms=${Math.round(performance.now() - started)}`)
        return result
      } catch (error) {
        console.warn(`[NotionBuild] request failed method=${method} ms=${Math.round(performance.now() - started)} status=${(error as { statusCode?: number })?.statusCode ?? '-'} timeout=${controller.signal.aborted}`)
        throw error
      } finally {
        clearTimeout(timer)
        release?.()
      }
    })
    this.tail = job.catch(() => {})
    return job
  }
}

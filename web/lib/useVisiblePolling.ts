import { useEffect, useRef } from 'react'

/**
 * Calls `fn` now and then every `ms`, but only while the document is visible.
 * Hidden (minimized / closed to tray / background tab) means no calls at all;
 * becoming visible again calls `fn` once and restarts the timer.
 * `ms: null` turns polling off; changing `key` restarts it.
 */
export function useVisiblePolling(fn: () => void, ms: number | null, key?: string) {
  const fnRef = useRef(fn)
  fnRef.current = fn

  useEffect(() => {
    if (ms === null) return
    let id: ReturnType<typeof setInterval> | undefined
    const sync = () => {
      clearInterval(id)
      if (document.visibilityState !== 'visible') return
      fnRef.current()
      id = setInterval(() => fnRef.current(), ms)
    }
    sync()
    document.addEventListener('visibilitychange', sync)
    return () => {
      clearInterval(id)
      document.removeEventListener('visibilitychange', sync)
    }
  }, [ms, key])
}

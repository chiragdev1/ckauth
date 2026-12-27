import { useContext, useEffect, useState } from 'react'
import { UNSAFE_DataRouterContext as DataRouterContext, type Blocker } from 'react-router'

const KEY = 'leave-guard'

// react-router's useBlocker, for one page at a time: while `holding`, the back button and links leave this page only once
// proceed() is called. written here because the hook itself would join the home page's first download, which has no room for
// it, while the router's own half of it is there anyway. e2e/admin-apps.spec.ts presses the real back button
export function useLeaveGuard(holding: boolean): Blocker {
  const router = useContext(DataRouterContext)!.router
  const [blocker, setBlocker] = useState<Blocker>(() => router.getBlocker(KEY, () => holding))

  // the same key with a new function replaces the old one
  useEffect(() => { setBlocker(router.getBlocker(KEY, () => holding)) }, [router, holding])
  useEffect(() => {
    const unsubscribe = router.subscribe(state => { const next = state.blockers.get(KEY); if(next) setBlocker(next) })
    return () => { unsubscribe(); router.deleteBlocker(KEY) }
  }, [router])

  return blocker
}

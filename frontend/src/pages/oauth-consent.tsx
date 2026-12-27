import { useEffect, useState } from 'react'
import { Navigate, useNavigate, useLocation } from 'react-router'
import { ApiRequestError } from '@/lib/api.ts'
import { useAuth } from '@/lib/auth.tsx'
import { answerPendingRequest, getPendingRequest, pageAfterFailure, type PendingRequest } from '@/lib/oauth.ts'
import { pendingRequestId } from '@/lib/oauth-request-id.ts'
import { useDocumentTitle } from '@/lib/use-document-title.ts'
import { Spinner } from '@/components/brand.tsx'
import { ConsentScreen } from '@/components/oauth-consent.tsx'

// /authorize/consent?request=<id>: where /authorize sends a signed-in person an app hasn't been allowed for yet, and
// where sign-in leads when the api says consent is needed. the page shows what the api returns and posts the answer;
// the api decides everything (whose request it is, what is granted, where to go next)
export function OauthConsent() {
  useDocumentTitle('Allow access')
  // URLSearchParams, not useSearchParams: the hook would add router code to the home page's first-load bundle
  const params = new URLSearchParams(useLocation().search)
  const id = pendingRequestId(params.get('request'))
  const { user, loading, signOut } = useAuth()
  const navigate = useNavigate()
  const [request, setRequest] = useState<PendingRequest | null>(null)
  const [pending, setPending] = useState(false)

  const fail = (caught: unknown) => {
    navigate(pageAfterFailure(caught instanceof ApiRequestError ? caught.status : undefined, id!), { replace: true })
  }

  useEffect(() => {
    if(!id || !user) return
    let current = true
    getPendingRequest(id).then(found => { if(current) setRequest(found) }, caught => { if(current) fail(caught) })
    return () => { current = false }
    // fail only navigates, so its identity changing on each render is no reason to fetch again
  }, [id, user])

  if(!id) return <Navigate to="/authorize/error?error=request_expired" replace />
  if(loading) return <Spinner />
  // signed out since (another tab, the session ended): sign in, then the api says where to go
  if(!user) return <Navigate to={`/sign-in?continue=${id}`} replace />
  if(!request) return <Spinner />

  const answer = async (allow: boolean) => {
    setPending(true)
    try {
      // a full navigation, to the app or (rarely) back to sign-in; the buttons stay disabled until the page unloads
      window.location.assign(await answerPendingRequest(id, allow, user.id))
    } catch (caught) {
      fail(caught)
    }
  }

  // signing out first, so the next sign-in is the account the person picks; the request waits for them (10 minutes)
  const switchAccount = async () => {
    setPending(true)
    await signOut()
    navigate(`/sign-in?continue=${id}`, { replace: true })
  }

  return (
    <ConsentScreen
      app={request.app}
      scopes={request.scopes}
      user={user}
      pending={pending}
      onAllow={() => answer(true)}
      onDeny={() => answer(false)}
      onSwitchAccount={switchAccount}
    />
  )
}

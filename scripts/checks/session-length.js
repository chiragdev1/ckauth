// the privacy policy and the sign-in page say how long a session lasts; production's setting decides it
// (REFRESH_TOKEN_EXPIRY in deploy/api.env.sample). they disagreed for weeks: a day in the text, 7 days on the server.
// called by check-repo.js

const PLACES = [
  ['policy', 'frontend/src/pages/legal.tsx, the refresh_token cookie', /lasts (\d+) days from the last time/g],
  ['policy', 'frontend/src/pages/legal.tsx, how long signed-in devices are kept', /\((\d+) days after it was last used\)/g],
  ['signIn', 'frontend/src/pages/sign-in.tsx, the signed-out notice', /haven't used it for (\d+) days/g],
]

// each argument is a file's text
export function checkSessionLength({env, policy, signIn}) {
  const days = env.match(/^REFRESH_TOKEN_EXPIRY=(\d+)d$/m)?.[1]
  if(!days) return ['deploy/api.env.sample: REFRESH_TOKEN_EXPIRY must be whole days, such as 7d, so the privacy policy can state it']

  const texts = {policy, signIn}
  return PLACES.flatMap(([text, place, pattern]) => {
    const said = [...texts[text].matchAll(pattern)].map(match => match[1])
    // reworded or repeated: the check would stop comparing without anyone noticing
    if(said.length !== 1) return [`${place}: expected the session length once, found it ${said.length} times (scripts/checks/session-length.js)`]
    return said[0] === days ? [] : [`${place}: says ${said[0]} days, but deploy/api.env.sample sets ${days}`]
  })
}

// the privacy policy and the sign-in page say how long a session lasts; REFRESH_TOKEN_EXPIRY decides it.
// this compares them with deploy/api.env.sample, which the server's own settings are copied from and which is all it can
// read. they disagreed for weeks: a day in the text, 7 days on the server.
// called by check-repo.js

const PLACES = [
  ['policy', 'frontend/src/pages/legal.tsx, the refresh_token cookie', /lasts (\d+) days from the last time/g],
  ['policy', 'frontend/src/pages/legal.tsx, how long signed-in devices are kept', /\((\d+) days after it was last used\)/g],
  ['signIn', 'frontend/src/pages/sign-in.tsx, the signed-out notice', /haven't used it for (\d+) days/g],
]

// each argument is a file's text
export function checkSessionLength({env, policy, signIn}) {
  // every line that sets it: docker uses the last of two
  const settings = [...env.matchAll(/^REFRESH_TOKEN_EXPIRY=(.*)$/gm)].map(match => match[1])
  const days = settings.length === 1 ? settings[0].match(/^(\d+)d$/)?.[1] : undefined
  if(!days) return ['deploy/api.env.sample: REFRESH_TOKEN_EXPIRY must be set once, in whole days, such as 7d, so the privacy policy can state it']

  const texts = {policy, signIn}
  return PLACES.flatMap(([text, place, pattern]) => {
    const said = [...texts[text].matchAll(pattern)].map(match => match[1])
    // reworded or repeated: the check would stop comparing without anyone noticing
    if(said.length !== 1) return [`${place}: expected the session length once, found it ${said.length} times (scripts/checks/session-length.js)`]
    return said[0] === days ? [] : [`${place}: says ${said[0]} days, but deploy/api.env.sample sets ${days}`]
  })
}

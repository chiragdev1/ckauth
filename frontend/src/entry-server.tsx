import { renderToString } from 'react-dom/server'
import { createMemoryRouter } from 'react-router'
import { App, routes } from './app.tsx'

// the landing page's words, for the files the build writes from them (scripts/llms-txt.js)
export { CONTACT_EMAIL, homeCopy, REPO_URL } from './pages/home-copy.ts'

// build-time only (scripts/prerender.js): the same tree as main.tsx, rendered in node for one url.
// nothing here runs effects, so auth stays "loading" and the theme stays "system", the same first render the browser makes
export function render(url: string) {
  return renderToString(<App router={createMemoryRouter(routes, { initialEntries: [url] })} />)
}

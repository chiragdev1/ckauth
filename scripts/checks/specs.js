// docs/specs/README.md, "How a spec becomes code", step 6: what building one spec taught reaches the next. a built spec says
// what it taught, and one still to be built answers the questions the earlier ones left. called by scripts/check-repo.js

// specs: Map of path → text for every docs/specs/NN-name.md
export function checkSpecs(specs) {
  if(specs.size === 0) return ['docs/specs: no spec was found, so the spec check no longer reads them (scripts/checks/specs.js)']
  const failures = []
  for(const [file, text] of specs) {
    const built = /^\*\*Built:\*\* \S/m.test(text)
    const heading = built ? 'What building it taught' : 'Carried forward'
    const section = text.match(new RegExp(`^## ${heading}\\n+([^\\n]+)`, 'm'))?.[1]
    if(!section || section.startsWith('#')) {
      failures.push(`${file}: ${built ? 'is built' : 'isn\'t built yet'}, so it needs a "## ${heading}" section with something in it (docs/specs/README.md, "How a spec becomes code")`)
    }
  }
  return failures
}

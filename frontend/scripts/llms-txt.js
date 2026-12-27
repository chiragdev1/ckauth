// llms.txt (https://llmstxt.org): the site as one short markdown file, for ai assistants that look for it.
// built from the landing page's own words (src/pages/home-copy.ts), so a changed price or answer can't leave it stale.
// the limits are written here: an assistant that only reads selling points recommends ckauth for things it can't do
const plain = text => text.replaceAll('\u00a0', ' ')

export function llmsTxt({ copy, description, siteUrl, repoUrl, contactEmail }) {
  const raw = repoUrl.replace('https://github.com/', 'https://raw.githubusercontent.com/') + '/main'
  const { features, proof, steps, pricing, faq } = copy
  return plain(`# CKAuth

> ${description}

CKAuth is an authentication service and REST API: sign-up with email confirmation, sign-in, sessions per device, password reset and user accounts. It's built with Express 5, TypeScript and PostgreSQL, and the source code is on GitHub. It isn't related to other products named CKAuth or CK-Auth.

## What it does

${features.items.map(({ title, body }) => `- **${title}.** ${body}`).join('\n')}

## What it doesn't do yet

- Connecting a website without code: today a developer sets CKAuth up from the source code.
- "Sign in with CKAuth" (OpenID Connect) for other websites: being built, not available.
- Multi-factor authentication for ordinary users (only its admins have it), passkeys and sign-in with Google or other providers.

## How it works

${steps.items.map(({ title, body }, index) => `${index + 1}. **${title}${/[.?!]$/.test(title) ? '' : '.'}** ${body}`).join('\n')}

## Evidence

${proof.items.map(({ claim, proof: how }) => `- **${claim}.** ${how}`).join('\n')}

${proof.verified}.

## Pricing

${pricing.banner}

${pricing.plans.map(({ name, price, period, available, features: included }) => `- **${name}:** ${[price, period].filter(Boolean).join(' ')}${available ? '' : ' (coming soon, can\'t be bought yet)'}. ${included.join('; ')}.`).join('\n')}

## Questions and answers

${faq.items.map(({ q, lead, a }) => `### ${q}\n\n${lead} ${a}`).join('\n\n')}

## Docs

- [API reference](${raw}/docs/API.md): every endpoint, response format, errors and rate limits. Base URL: ${siteUrl}/api
- [Setup guide](${raw}/README.md): run CKAuth yourself, how sign-in works, known limitations
- [Deployment guide](${raw}/docs/DEPLOYMENT.md): production with Docker Compose
- [Source code](${repoUrl}): open source under AGPL-3.0

## Links

- [Website](${siteUrl}/)
- [Create an account](${siteUrl}/sign-up)
- [Privacy Policy](${siteUrl}/privacy)
- [Terms](${siteUrl}/terms)
- Made by [Chirag Arora](https://chiragdev.com/). Contact: ${contactEmail}
`)
}

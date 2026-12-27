// what the race tests and the generated-input tests share. small counts by default, so `pnpm test` stays quick; the proof
// workflow (.github/workflows/proof.yml) asks for the full ones (docs/specs/07-proof.md, P7 and P8)

// how many rounds or cases. a value that isn't a positive number stops the run: a typo must not turn a proof into nothing
export function countFrom(setting: 'RACE_ROUNDS' | 'FUZZ_CASES', usual: number) {
  const value = process.env[setting]
  if(value === undefined || value === '') {
    return usual
  }
  if(!/^[1-9][0-9]{0,6}$/.test(value)) {
    throw new Error(`${setting} must be a positive number`)
  }
  return Number(value)
}

// a failure names its seed, and FUZZ_SEED=<n> runs the same values again
export const seed = Number(process.env.FUZZ_SEED ?? Date.now() % 2 ** 31)

// mulberry32: a tiny, fast, seedable generator (Math.random can't be seeded)
export function randomFrom(start: number) {
  let state = start >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32
  }
}

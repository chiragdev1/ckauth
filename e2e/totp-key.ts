// encrypts the admins' second factors in the e2e database. fixed, not random like the other keys: the api and the
// manage-users command a test runs are two processes and need the same one. it protects nothing real
export const E2E_TOTP_KEY = 'e2'.repeat(32)

// The public keys that sign stable launcher builds, in the order their
// signatures are tried: the same keys, in the same order, as
// binary-installer/src/verify/keys/stable/ (main.pem, then standby.pem).
// tests/trusted-keys.test.js fails when the two differ. Never replace or
// remove a key: every published package trusts the keys it shipped with.
module.exports = [
  // main.pem (key id 9dd28f2e)
  `-----BEGIN PUBLIC KEY-----
MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAERIllVkOyhCLNlUiLFXYllrZye4ZH
bNhCqiMrAfaFFr3DZGW7uXdC0Hy+DU219DUkb/yrvrWPCOuq39VIi9YOLg==
-----END PUBLIC KEY-----
`,
  // standby.pem (key id a617701c)
  `-----BEGIN PUBLIC KEY-----
MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEg4jCcKCCAAm96mIqngVJQ5sZ4Ybw
zRMJx1Dlz8vKzuucC6QWXMv0g4f0Y+02BjpSmnyavzvWeTPx7XehdXtrbw==
-----END PUBLIC KEY-----
`,
]

# Trusted release keys

Public keys this launcher trusts, one PEM file per key, compiled in:

- `stable/`: keys that sign stable releases.
- `canary/`: keys that sign canary builds.

`stable/` holds two keys: `main.pem` (AWS KMS) and `standby.pem`, kept
outside that AWS account, so losing one key does not need a new launcher.
Launchers keep trusting an exposed key until they are replaced by a launcher
built without it. The launcher release refuses to build until both are here. `canary/`
holds `main.pem`. A key for one channel never verifies the other. When a channel has more than one key, the launcher accepts
a release signed by any of them and asks for the signature of `main.pem`
first. Only launchers built with a key trust it, so add a second key before it
is needed. Never replace or remove a key here: every launcher already released
trusts the keys it was built with. Rotation and verification by hand are
described in RELEASE_PROCESS.md, section "Release signing".

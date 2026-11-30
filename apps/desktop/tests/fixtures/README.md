# Network test fixtures

The PEM files contain synthetic certificates and a public test-only private key.
Never use this key or trust these certificates in production. Test CA trust is
limited to isolated test processes and disposable browser profiles.

The legacy MZAR v1/v2 archives contain synthetic profiles exported by the
pre-network implementation. The v3 fixture was exported by commit `400f22c`.
Their test passphrase is `legacy-fixture`.

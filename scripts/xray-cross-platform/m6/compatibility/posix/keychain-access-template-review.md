# K2 initial access template correction

Original evidence: product run `47219574523`, candidate `4b59930ce77034da50bf44a36bfc4965f16b33190a50f13d88c3371619559db2`, ARM artifact `15782560935`, archive SHA256 `40e64972500a3e3dcc6073da3557e097fb22de8625db86ff0f016f8b1b731cfa`. Its fixture remains `FAIL / NATIVE_HELPER_FAILED_create_1`; the native gate and probes were not executed. Independent recovery passed and did not change that failure.

`KEYCHAIN_FIXTURE:INITIAL_APP_COUNT:0` identifies a failed assertion. The trailing zero was supplied by the common `require()` failure helper; it was **not an observed application count**.

Apple's public Security implementation at commit `db15acbe6a7f257a859ad9a3bb86097bfe0679d9` establishes the relevant semantics:

- [Access.cpp](https://github.com/apple-oss-distributions/Security/blob/db15acbe6a7f257a859ad9a3bb86097bfe0679d9/OSX/libsecurity_keychain/lib/Access.cpp): `makeStandard` creates an owner, an unlimited ENCRYPT entry, and a limited application entry. `copySecACLs` includes the owner component. The owner uses CHANGE_ACL and an empty application list with a prompt.
- [SecACL.cpp](https://github.com/apple-oss-distributions/Security/blob/db15acbe6a7f257a859ad9a3bb86097bfe0679d9/OSX/libsecurity_keychain/lib/SecACL.cpp): `SecACLCopySimpleContents` returns null for allow-all and a non-null array for an application list. These representations must remain distinct.
- [ACL.cpp](https://github.com/apple-oss-distributions/Security/blob/db15acbe6a7f257a859ad9a3bb86097bfe0679d9/OSX/libsecurity_keychain/lib/ACL.cpp): `remove` marks an ACL invalid/deleted but keeps it in the map. Calling the raw serializer immediately after removal is not a valid absence check.
- [SecAccess.cpp](https://github.com/apple-oss-distributions/Security/blob/db15acbe6a7f257a859ad9a3bb86097bfe0679d9/OSX/libsecurity_keychain/lib/SecAccess.cpp): public `SecAccessGetOwnerAndACL` and `SecAccessCreateFromOwnerAndACL` allow retaining the exact owner and rebuilding a bounded entry set.

The old loop treated every non-null application list as the three-product limited entry. The corrected implementation requires exactly three initial components: prompt-only owner with no trusted applications, one null-list ENCRYPT entry, and one three-application limited entry with the exact initial right set. It validates raw CSSM prompt/code subjects and all A/B/D designated-requirement bytes, then reconstructs the unchanged owner and a single DECRYPT entry. Re-reading the new access object must show that same owner, exactly one non-delegated DECRYPT entry, and the same three requirements. Unknown, duplicate, missing or expanded entries fail before a private Keychain is created.

The early SDK probe executes the same in-memory construction using three explicit references to its own signed helper. Its distinct result is `PASS_MEMORY_ACCESS_TEMPLATE_ONLY`, with `productIdentitiesTested=false` and `keychainCreated=false`. It does not inspect user items, create a Keychain or grant K2 acceptance. Actual A/B/D preparation returns `PASS_EXACT_NATIVE_ACCESS_TEMPLATE`, then the lease independently checks that template against its original identities before partition preparation. The existing exact partition allowlist, sealed audits, unauthorized-helper denial, restoration and independent recovery requirements remain mandatory.

Bounded diagnostics now emit separate `KEYCHAIN_ACL_OBSERVATION` fields for index, nullness, actual application count, rights mask and prompt flags. They contain no secret, raw item data or application path.

Local validation covers the JavaScript contracts and rejection cases, plus Python lease regression. Windows cannot validate Security.framework behavior. Native SDK compilation and the new early memory probe, followed by the original K2 gate, remain required on both Mac architectures. Original failed artifacts must not be rewritten or retrospectively marked passed.

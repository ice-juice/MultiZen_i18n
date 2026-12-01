# Browser automation

MultiZen's shared Playwright execution layer and optional Jev decision modules.

The ordinary entry point exports execution only. Jev is loaded through the `./jev` subpath after the desktop host checks the profile opt-in, credential, rules and application network. Atomic actions and deterministic batches never call a model.

## Boundaries

- The desktop drivers own browser/context lifetime. Borrowed pages carry service, launch and tab identity; releasing a lease does not close the browser.
- Snapshots retain real node handles, frame/document identity and bounded pagination. A replaced node cannot inherit an old ref. The executor activates the explicitly selected task tab before an interactive action, then rechecks the node and cancellation.
- The host owns write locks, request IDs, a durable action journal, jobs and cancellation. A lost response or unknown effect is never a reason to replay a write.
- Jev can select only supplied operations, targets and value keys. Action applicability, operation classification, targets and values are independent typed questions; only answers matching the chosen operation are consumed. A model's done answer still requires independent task assertions.
- Factory rules are compiled, versioned and read-only. User preferences occupy a separate text block after the factory block. Required constraints are enforced in code, not solely by prompt wording.
- User rules are edited with an external application selected by the user. No Markdown/text editor is included.
- Jev transport requires an injected application request function. It has no proxy field, environment credential lookup, alternate endpoint or direct-network fallback.

## Source references

This implementation uses original local code, informed by the following MIT-licensed projects and the checked-in feasibility probes. It does not import their complete browser loops or lifecycle policies.

| Reference | Pinned commit | Ideas retained |
| --- | --- | --- |
| [jkudish/jev-browser](https://github.com/jkudish/jev-browser) | `cd425fac72927ac0ca762b8d63b2a1f9b1c236a7` | Borrowed-page ownership, explicit transport, bounded tasks and cancellation |
| [Ying-Kai-Liao/jev-browser](https://github.com/Ying-Kai-Liao/jev-browser) | `b407745d1c670e6738118c5e11726916f02bfa5a` | Goal plus values, compact observations, independent typed questions and handoff |
| [browser-use/jev-ultrafast](https://github.com/browser-use/jev-ultrafast) | `86e0096bf086cc327dccfc365e6cf06af38ac7e6` | Node identity, shared observations, conservative unknown-effect handling |

Reproduction and current evidence live in `scripts/jev-validation` and `scripts/automation-implementation` at the repository root. A passing component test does not establish general website accuracy, fingerprint invisibility or DSH end-to-end speed improvement.

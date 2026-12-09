# Photoshop 25 compatibility build

This local modification of Fulla targets Photoshop 25.0 and later, including 25.12. The current custom-provider build is 0.1.4. It is not an upstream release.

## Request size and stage timings (0.1.4)

The 9Router payload now includes only `images: [source, mask, ...contextAndReferences]`. Duplicate top-level `image` and `mask` base64 aliases have been removed. Source image dimensions, mask conventions and reference order are retained. The OpenAI JSON adapter retains its required alpha-mask field and no longer encodes an unused grayscale mask.

The run card reports live, non-overlapping stage durations, with separate request/response/decode rows per variation. Result-URL downloads are measured when used. Photoshop placement, masking, tone correction and restoration have separate stages. Durations remain visible after a failure or cancellation, and late network responses cannot update a finished run. Upload/routing/queue/model time cannot be separated precisely by the client; a streamed response can continue generating while its body is read. No artificial wait is added.

Deterministic tests cover payload duplication, timing boundaries across variations, stopped/late requests and error-state panel rendering. The updated native `customTransport` scenario checks the canonical payload and timing stages using synthetic images and a fake response; native checks must run after reloading this build.

## Custom provider and scrolling update (0.1.3)

The panel now exposes only one configurable provider. Its name, base URL, API format, model IDs and output size are editable. 9Router uses `/v1/models/image` and `/v1/images/generations`; OpenAI-compatible JSON editing uses `/v1/models` and `/v1/images/edits`. The key is optional for unauthenticated gateways, stored separately in secure storage, and never reused for a changed server address. Model discovery does not perform a generation. Each requested variation is sent separately so cancellation can stop the next operation; image requests are not automatically retried.

Original image and mask semantics are retained. 9Router receives the source, a separate black/white selection image, optional scene context and references. No montage or altered source proportions are used. Some upstream model adapters ignore extra images or masks; this plugin cannot add those capabilities to a model. Responses can be JSON or completed 9Router SSE, with base64 images or downloadable URLs. Keys are never sent in image-download headers, and authenticated API requests reject redirects.

The Generate button has its own row; each tab scrolls, the settings form is vertical, and negative scroll margins have been removed. Native layout verification for this update is pending. The native 28/29 result below belongs to the preceding build, not the current custom panel.

After restarting Photoshop and opening Fulla, trigger `{"only":["customTransport","customPanelLayout"]}` in `selftest.json` under the plugin's data folder. These scenarios test synthetic image requests/placement and reachable form controls at 320×400 and 320×620, without calling the user's gateway. Existing provider-specific UI scenarios are historical and do not describe the custom form.

## Changes

- The manifest permits Photoshop 25.0 and later and explicitly selects Photoshop API version 2.
- Generation checks the host version and all five Imaging API operations it uses before sending a paid provider request. An incomplete host reports the missing operations.
- Existing strip-based pixel reads, manual downsampling, selection masks, history rollback and optional tone corrections are retained. No newer DOM selection methods are required.
- Installation requirements in the documentation match the new minimum. The Windows installer reads its minimum from the manifest automatically.

## Verification

All 110 automated tests pass on Node 22.17.1 using `node --experimental-strip-types --experimental-test-isolation=none --test "test/**/*.test.js"`. Type stripping is needed for the site's existing TypeScript tests on this Node version; isolation is disabled because this environment prevents child-process spawning. `npm run package` builds the CCX and Windows ZIP successfully.

Unit tests simulate Photoshop 25.0, 25.12 and newer hosts, reject hosts below 25, and check missing Imaging API operations. These tests cannot establish actual Photoshop or UXP runtime behavior. The original project's historical self-test results on Photoshop 27 do not validate this build on 25.

### Native run on 2026-11-24

The installed development copy ran 29 selected scenarios on the user's Photoshop 25.12 installation: **28 passed, 1 failed**, in about 68 seconds. The raw report is saved locally at `test-results/photoshop-25.12-selftest.json`. Its `host` field is empty because `app.version` was unavailable; the installation's executable reports product version 25.12 and UXP uses its PHSP/25 storage.

Successful scenarios cover fill, remove, ellipse and edge masks, select-all, variation switching, references, a 24 MP image, transparency, expansion into empty canvas, 300 ppi, 16-bit documents, odd output sizes, rollback on an invalid image, cancellation, missing selection, RGB tone correction, local tone correction, Adobe RGB PNG/JPEG handling, panel menus, reference controls, widths, tabs and layout. The picker scenario skipped its saved-provider section because no API key was configured; its settings section ran.

In this run, `grayscaleTone` failed because Photoshop refused the Curves smart filter. The subsequent offline patch tries the same fitted points as a clipped Curves adjustment layer when the grayscale filter fails. Simulated tests check its creation, clipping descriptor and replacement on variation changes. Its brightness and clipping on Photoshop 25.12 still require a native run.

These scenarios use synthetic images and a stand-in AI provider. No live generation or provider-network scenario was requested, no provider key was configured, and no provider credit was used. Network access and actual AI generation remain unverified. Only this 25.12 installation has been tested natively; 25.0 and newer major versions were simulated in unit tests.

## Installation

Use the generated CCX with Creative Cloud, or extract the Windows ZIP, close Photoshop and run `Install Fulla.bat`. UXP panels are registered through UXP; copying this repository into Photoshop's ordinary `Plug-ins` directory alone does not register the panel. For this native run, the development copy was installed directly with the local PowerShell installer and registered in the user's UXP plugin list, without Creative Cloud.

## Adobe references

- [Photoshop API changelog](https://developer.adobe.com/photoshop/uxp/ps_reference/changelog/)
- [Imaging API](https://developer.adobe.com/photoshop/uxp/2022/ps-reference/media/imaging)

The implementation keeps the existing native Spectrum widgets and legacy DOM calls. It does not introduce DOM methods such as `append`, `prepend` or `replaceChildren` that the changelog lists under Photoshop 26.

# Vira Ai

Based on [Fulla](https://github.com/toorop/fulla), for Photoshop 25.0 and later.

Select an area, describe the change and generate through your own image gateway. The original selection mask, reference-image workflow, variation switching and undo behavior are retained. This is a local build, not an upstream release.

## Custom provider

The built-in OpenRouter, Google and OpenAI accounts and catalogues have been removed from the panel. There is one configurable provider with your own name, base URL, optional API key and editable list of model IDs.

1. Open **Plugins > Vira Ai**, then **Provider settings** from the panel menu.
2. Enter the provider name and Base URL. A root address or a /v1 address is accepted. For a local server use localhost with its actual port.
3. Select **9Router — Images generations**, or **OpenAI — Images edits (JSON)** for a server that supports that specific format. Multipart-only servers are not supported by this build.
4. Enter a key if the server requires one. Keys use Photoshop secure storage. Leaving it blank keeps the saved key only when the server address stays the same; changing the address clears the old key unless a replacement is entered.
5. Click **Test connection / Load models**, or enter model IDs manually, one per line. With 9Router this reads /v1/models/image. It does not generate a paid image.
6. Click **Save provider**. Choose a saved model and an available output size in **Options**.

9Router requests use /v1/images/generations. Images and the selection mask are sent separately, using the original mask prompt conventions; no source/mask montage is introduced. JSON and final SSE responses, base64 images and image URLs are accepted. Model capabilities vary: some 9Router adapters forward only the first image and can ignore a mask or additional references. Choose an edit-capable model; Photoshop still clips the returned result to the original selection. See [9Router image documentation](https://github.com/decolua/9router/blob/master/skills/9router-image/SKILL.md).

Custom addresses require the UXP network permission for all domains. Requests use only the address entered in the form and image URLs returned by that service. API keys are not included when downloading a result from an image URL. API requests refuse redirects so older UXP versions cannot forward the key to a different server. Plain HTTP endpoints are supported; use HTTPS for a remote service when available.

## Photoshop 25 layout

Open **Provider settings** from the Photoshop menu in the top-right corner of the Vira Ai panel. Use **Options** to choose the model, one or two variations, quality and size. With 9Router, two variations use two concurrent requests with one image each. The **Generate** tab shows an activity indicator and elapsed seconds during generation. **Done** leaves the chosen result in the document, **Discard** removes its generated layers, and **Retry** uses the original prompt, image and selection. A successful retry replaces the previous result.

## Install

Close Photoshop, extract the Windows ZIP and run **Install Vira Ai.bat**. This installs directly into the user's UXP folders without Creative Cloud. Alternatively install the CCX through Creative Cloud.

## GitHub releases

Run `npm run source` for a source ZIP that excludes local credentials and test photos. Push the extracted source to your repository and tag the version in the manifest, for example `v0.1.28`. The release workflow builds the installers with that repository as their update source and creates a draft release. Publish the release to make it visible to **Check for updates**.

Local builds check `erfangogai/vira-ai` by default. To package for a different public repository, set `VIRA_GITHUB_REPO` to its GitHub `owner/repository` before running `npm run package`. The updater checks published versions and opens the release in your browser for installation.

After an update, restart Photoshop so it loads the new scripts and network permissions.

## Verification and limitations

The run card shows live stage durations and retains them after success, cancellation or an error. Stages cover image reading, preparation, each variation's upload/wait for response headers, response reading, decoding, optional result-URL download, validation, layer placement, masking, tone correction and selection restoration. Reading a streamed response may include server generation; the client cannot isolate server queue/compute time without server logs. Timing rows do not contain keys, prompts or image data.

9Router image and mask data appear only in the ordered `images` array; duplicate `image` and `mask` aliases have been removed. The OpenAI JSON format still uses its separate alpha-mask parameter. Source/mask PNGs and references are prepared once and reused across variation requests.

Run `npm test` (on Node 22, use `node --experimental-strip-types --experimental-test-isolation=none --test "test/**/*.test.js"`) and `npm run package`. No runtime dependencies are required.

The preceding 0.1.2 compatibility build passed 28 of 29 native scenarios on this Photoshop 25.12 installation. Its grayscale Curves correction failed and remains unresolved. Those results do not validate this new provider or layout; development scenarios customTransport and customPanelLayout are available for native verification after reloading the plugin. Real 9Router connectivity and paid image generation require an available server and compatible model. See [Compatibility notes](docs/compatibility.md).

## Development

Plugin code is CommonJS for UXP. The configurable adapter is plugin/src/providers/custom.js; the controller is plugin/main.js. Legacy provider adapters remain in the source tree only for historical tests and the development harness; release packages exclude them, the old account-connect code and the self-test harness.

The development self-test is described in [Compatibility notes](docs/compatibility.md). Only selected scenarios should be used with the custom panel; old provider-specific UI tests target the original upstream interface.

## Credits and license

Fulla by Stéphane (toorop), originally based on [OpenFill](https://github.com/damanjz/openfill) by Daman Reddy. [MIT](LICENSE).

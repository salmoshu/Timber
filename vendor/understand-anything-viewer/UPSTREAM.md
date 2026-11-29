# Understand-Anything Viewer

This directory contains the dashboard distribution from the official
[Understand-Anything v2.9.8 viewer release](https://github.com/Egonex-AI/Understand-Anything/releases/tag/v2.9.8).
Its source is in
[`packages/dashboard`](https://github.com/Egonex-AI/Understand-Anything/tree/v2.9.8/understand-anything-plugin/packages/dashboard).
See [LICENSE](LICENSE) for the upstream MIT license.

Release asset: `understand-anything-viewer.tgz`

SHA-256: `37393fc364e7c71b13ea657b9b2bca91c8232474dd7e6efb9f627e72a87ef65c`

Timber keeps the released JS and CSS chunks and favicons unchanged. The HTML
excludes Google Fonts so the viewer can run offline. The upstream project's
sample graph and standalone CLI are not packaged. Timber supplies the project
graph and permitted source files through its own read-only adapter.
The HTML also loads Timber's `assets/timber-domain-view-v1.js` companion.
It uses the pinned v2.9.8 store export `u` once to honor `?view=domain` after
that session's domain graph has loaded. When upgrading the distribution,
update the import and verify the generated and imported domain views in
`scripts/smoke-ua-viewer.cjs`.
`assets/timber-knowledge-selection-v1.js` observes the selected node or open
source in that store and sends its name and optional path to Timber as search
hints.
`assets/timber-presentation-keys-v1.js` forwards an unused Escape to Timber's
presentation control, after giving the dashboard's local overlays, selection,
and drill-down navigation priority. It uses the same store export. F remains
the dashboard's filter shortcut.
It also fits the active graph after viewport changes in presentation and
restores the normal viewport on exit. `src/main/ua-viewer-viewport.ts`
registers the pinned dashboard's React Flow controllers through `onInit`,
without modifying the released asset.

The embedded HTML also loads Timber's `assets/timber-architecture-theme-v1.js`
and CSS companion. They apply the app's resolved architecture palette without
reloading the frame or changing upstream graph layout. Both viewers share
canvas, dot and connection colors. UA uses square canvas corners. The UA stylesheet follows Archify
Classic's semantic strokes while retaining UA's node and diff states. The
React Flow and dashboard selectors are checked by the desktop smoke test.

`src/main/ua-viewer-chrome.ts` groups the original desktop filter, export,
path and shortcut controls in one menu and adds a collapsible information and
files sidebar. The compact layout reuses upstream controls and graph state.
Its pinned bundle markers are covered by `scripts/test-ua-viewer-chrome.mjs`.

When Timber serves the pinned dashboard, `src/main/ua-viewer-freshness.ts`
adapts its freshness loader to accept Timber's workspace-only result as
"no comparison". Workspace preview has no fixed source commit, and Timber
already labels it outside the Viewer. Fixed Git previews still use the upstream
status validator. Recheck the adapter and `scripts/test-ua-viewer-freshness.mjs`
when upgrading the distribution.

`src/main/ua-viewer-onboarding.ts` adapts the welcome check and the explicit
permanent dismissal action. Timber saves the decision in its own profile and
passes `onboard=off` to subsequent Viewer sessions, which intentionally have
separate origins. Check `scripts/test-ua-viewer-onboarding.mjs` on upgrades.

The bundled layout engine [elkjs](https://github.com/kieler/elkjs/tree/0.9.3)
is distributed under the [Eclipse Public License 2.0](licenses/elkjs-LICENSE.md).
Upstream dependency versions are recorded in the release's
[`pnpm-lock.yaml`](https://github.com/Egonex-AI/Understand-Anything/blob/v2.9.8/pnpm-lock.yaml).

# Third-Party Notices

Engineering Runtime contains substantial source derived from the Pi project by Mario
Zechner and contributors, originally distributed under the MIT License.

Baseline provenance:

- upstream project: `earendil-works/pi`
- immutable source commit: `d7296c063b7971a7298769cfff1a167a9a16f8ed`

The repository `LICENSE` retains the applicable MIT permission and copyright notice.
Renamed and adapted packages including providers, `packages/runtime/src/turn`, TUI,
CLI behavior, authentication, model discovery, and observability contain derived code.
Compare with the source commit above for file-level provenance; this repository's own
history starts after the derivation. Engineering Runtime-specific additions and
modifications are maintained by Engineering Runtime contributors under the same license.

Names and service identifiers retained in compatibility code—such as legacy extension
package aliases, the `pi` resource-manifest key, legacy on-disk import paths, and the
`pi-messages` protocol name—do not indicate product ownership or endorsement. They are
temporary interoperability surfaces.

# Sidebar version badge

Adds a compact version label directly beside the **HARNESS** wordmark and the account balance in the free space at the right of the brand row, before the sidebar collapse button. The version is read from the running Host's release metadata (`__DSH_BOOT__.release.version`), so it changes when DSH is upgraded.

The balance shows the topped-up wallet for the selected currency in the format `$12.00` or `¥73.90`. USD (`$`) is the default. Click the balance to switch between USD and CNY (`¥`); the last choice is stored in local storage.

The brand row is fluid: when the sidebar narrows, the wordmark shrinks and the balance stays in the same row instead of overlapping the HARNESS badge, version, or other controls. At normal widths the wordmark renders at its full size.

The badge reads the balance cached by DSH's account UI every 500 ms. That cached value alone is not live: DSH re-reads the balance only on sign-in changes or when its Settings entry refreshes it. While signed in and the page is visible, this plugin asks DSH's own account refresh operation to update the shared account snapshot on initial mount, when the tab regains focus or visibility, about 1.2 seconds after any agent response finishes, and as a fallback every 30 seconds. Requests are coalesced with a two-second minimum gap; hidden tabs do not poll. After a response the badge therefore reflects the new topped-up balance without opening Settings or reloading the page.

The plugin occupies the existing `sidebar.brand.name` slot and positions the clickable balance inside the surrounding brand row. It adds no model requests, credentials, configuration, or keyboard shortcuts.

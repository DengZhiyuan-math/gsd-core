---
type: Fixed
pr: 4132
---
**Global Runtime Surface changes now remain materializable after the installing package disappears.** Source-dependent global installs provision manifest-owned raw command and agent corpora below `gsd-core/`, while agents-only and empty layouts receive only what their descriptors require. Source selection uses one complete provider for the whole layout, retains the complete legacy Claude marker path, rejects incomplete or escaping corpora, and preserves local-install behavior.

Surface materialization is now a recoverable, state-last transaction across every GSD-owned artifact entry and an optional planning gate update. All kinds stage before mutation; a durable journal records exact old/new state and custody paths; crashes reconcile to all-old or all-new; conflicts retain custody; mixed gate writes use surface-lock then planning-lock order; and installers share the surface lock. Fresh and upgraded Codex/Claude installs can materially change a surface using only deployed modules and the installed corpus, while an unmigrated source-less deployment fails with an install/upgrade diagnostic before changing state or artifacts.

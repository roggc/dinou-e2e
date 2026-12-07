# Changelog — Dinou `10.0.15`

All notable core fixes and optimizations included in Dinou `10.0.15` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [10.0.15] - 2026-12-07

### Fixed

- **Eliminated 2× inline RSC Flight payload duplication in `formatRscPushScript()` across all SSG, ISR, Dynamic SSR, and PPR routes (`dinou/core/inline-rsc.js`)**:
  - Previously, `formatRscPushScript(kind, chunkStr)` interpolated the JSON-encoded RSC chunk string `${encoded}` twice inside every emitted `<script>` tag:
    ```js
    return `<script>(self.${arrName}=self.${arrName}||[]).push(${encoded});if(self.${pushFn})self.${pushFn}(${encoded});</script>`;
    ```
    This doubled the byte size of every inline RSC payload across SSG, ISR, dynamic SSR, and PPR responses (e.g. adding ~45 KB of redundant bytes on payload-heavy home pages and ~460 KB across `dinou-e2e`'s pre-rendered HTML artifacts) and also pushed late streamed chunks into `self.__DINOU_RSC_*__` even after `consumeInlineRscResponse()` had already drained the queue and attached `self.__DINOU_RSC_*_PUSH__`.
  - Updated `formatRscPushScript()` in `dinou/core/inline-rsc.js` to pass `${encoded}` once into an IIFE with a mutually exclusive `if / else` dispatch:
    ```js
    return `<script>(function(c){if(self.${pushFn})self.${pushFn}(c);else(self.${arrName}=self.${arrName}||[]).push(c);})(${encoded});</script>`;
    ```
    cutting inline RSC payload size by ~50% across every rendering mode and avoiding redundant array retention once streaming consumption begins.
  - Updated `stripInlineRscFromHtmlString()` in `dinou/core/inline-rsc.js` to match and strip both the new single-copy IIFE format and the legacy `10.0.14` push format for full backward compatibility with already-cached HTML artifacts.

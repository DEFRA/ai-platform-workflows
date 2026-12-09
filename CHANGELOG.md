# Changelog

## [2.4.0](https://github.com/DEFRA/ai-platform-workflows/compare/v2.3.0...v2.4.0) (2026-12-09)


### Features

* pin settings releases and write schema 2 auto pins (T30, T31, T13) ([#47](https://github.com/DEFRA/ai-platform-workflows/issues/47)) ([7cf8180](https://github.com/DEFRA/ai-platform-workflows/commit/7cf818093a765766a0c67e22cd473de2ec4c879c))

## [2.3.0](https://github.com/DEFRA/ai-platform-workflows/compare/v2.2.2...v2.3.0) (2026-12-07)


### Features

* read parameters at the pin's settings (T8 to T10) ([#42](https://github.com/DEFRA/ai-platform-workflows/issues/42)) ([5ac1671](https://github.com/DEFRA/ai-platform-workflows/commit/5ac1671e8ef564c2b4b89057602095ee368b0b74))

## [2.2.2](https://github.com/DEFRA/ai-platform-workflows/compare/v2.2.1...v2.2.2) (2026-12-07)


### Bug Fixes

* resolve cross-spawn and minimatch npm audit advisories ([#44](https://github.com/DEFRA/ai-platform-workflows/issues/44)) ([2ac54b4](https://github.com/DEFRA/ai-platform-workflows/commit/2ac54b47e4cf9cd9d6c1982f4b8ef5eebff8df43))

## [2.2.1](https://github.com/DEFRA/ai-platform-workflows/compare/v2.2.0...v2.2.1) (2026-11-19)


### Bug Fixes

* warn, naming what is missing, when the events queue is half configured ([#26](https://github.com/DEFRA/ai-platform-workflows/issues/26)) ([82340dc](https://github.com/DEFRA/ai-platform-workflows/commit/82340dcfbebac0d92e5469627d9831f20a621af7))

## [2.2.0](https://github.com/DEFRA/ai-platform-workflows/compare/v2.1.0...v2.2.0) (2026-11-13)


### Features

* print run report notices in the apply summary ([#33](https://github.com/DEFRA/ai-platform-workflows/issues/33)) ([9eb2488](https://github.com/DEFRA/ai-platform-workflows/commit/9eb2488163d8f1e1f65a8dd3a682d0bb754b39d6))

## [2.1.0](https://github.com/DEFRA/ai-platform-workflows/compare/v2.0.4...v2.1.0) (2026-11-10)


### Features

* run submit, pause and the pause gate in {env} with deployment: false ([#31](https://github.com/DEFRA/ai-platform-workflows/issues/31)) ([76d3887](https://github.com/DEFRA/ai-platform-workflows/commit/76d3887910027e452ba1b86d668bc42f80167dde))

## [2.0.4](https://github.com/DEFRA/ai-platform-workflows/compare/v2.0.3...v2.0.4) (2026-10-29)


### Performance Improvements

* start the apply sooner and run Terraform with parallelism 20 ([#27](https://github.com/DEFRA/ai-platform-workflows/issues/27)) ([4534e21](https://github.com/DEFRA/ai-platform-workflows/commit/4534e213565ad09fff8563dad493ae3139327720))

## [2.0.3](https://github.com/DEFRA/ai-platform-workflows/compare/v2.0.2...v2.0.3) (2026-10-29)


### Bug Fixes

* send status events faster, in batches, and show what was not sent ([#24](https://github.com/DEFRA/ai-platform-workflows/issues/24)) ([d0813d1](https://github.com/DEFRA/ai-platform-workflows/commit/d0813d1d34080b9ba0a538366e7aaaa3cb7a40f6))

## [2.0.2](https://github.com/DEFRA/ai-platform-workflows/compare/v2.0.1...v2.0.2) (2026-10-29)


### Bug Fixes

* say which claims the refused events token had ([#22](https://github.com/DEFRA/ai-platform-workflows/issues/22)) ([279c7b0](https://github.com/DEFRA/ai-platform-workflows/commit/279c7b0e90e4cb690c59e969699d6402c60b71db))

## [2.0.1](https://github.com/DEFRA/ai-platform-workflows/compare/v2.0.0...v2.0.1) (2026-10-29)


### Bug Fixes

* check the rulesets' bypass lists only where the token can read them ([#20](https://github.com/DEFRA/ai-platform-workflows/issues/20)) ([8adaa1c](https://github.com/DEFRA/ai-platform-workflows/commit/8adaa1c819e488647b98e1561f265cd93aa08b3a))

## [2.0.0](https://github.com/DEFRA/ai-platform-workflows/compare/v1.1.1...v2.0.0) (2026-10-28)


### ⚠ BREAKING CHANGES

* callers must move to workflows v2. submit-desired-state takes action write, remove or revert (abandon is removed), requires path, and adds cdp_request_id and expected_base. The state repositories' callers move to @v2 in their own pull requests.

### Features

* commit to main directly and send status events (workflows v2) ([#17](https://github.com/DEFRA/ai-platform-workflows/issues/17)) ([75aeb13](https://github.com/DEFRA/ai-platform-workflows/commit/75aeb13f2cddd3627027f503e5c82766e2295677))


### Bug Fixes

* pin the release workflows' own actions to the merge commit until v2 exists ([#18](https://github.com/DEFRA/ai-platform-workflows/issues/18)) ([5788716](https://github.com/DEFRA/ai-platform-workflows/commit/5788716391acef47b1d69c4cdc5d0bc7309f056f))

## [1.1.1](https://github.com/DEFRA/ai-platform-workflows/compare/v1.1.0...v1.1.1) (2026-10-19)


### Bug Fixes

* merge validated pull requests without a person, and add the repository settings script ([#10](https://github.com/DEFRA/ai-platform-workflows/issues/10)) ([b773471](https://github.com/DEFRA/ai-platform-workflows/commit/b773471b4e36841fa4c40fc236a83d2a08517fc4))

## [1.1.0](https://github.com/DEFRA/ai-platform-workflows/compare/v1.0.0...v1.1.0) (2026-10-15)


### Features

* pass team_registrations to the tenants apply ([#8](https://github.com/DEFRA/ai-platform-workflows/issues/8)) ([19ad7b5](https://github.com/DEFRA/ai-platform-workflows/commit/19ad7b56042fd964cf7afb77b4ec3041ef41ae70))

## 1.0.0 (2026-10-15)


### Features

* add the reusable GitOps workflows, actions, modules and scripts ([#1](https://github.com/DEFRA/ai-platform-workflows/issues/1)) ([907d74b](https://github.com/DEFRA/ai-platform-workflows/commit/907d74b14933c99934328422f6c6515ab41e42da))


### Bug Fixes

* ignore the release-please manifest in prettier ([#7](https://github.com/DEFRA/ai-platform-workflows/issues/7)) ([91857b4](https://github.com/DEFRA/ai-platform-workflows/commit/91857b48dc4a14f598177fbcab27bafe602a171e))
* pass secrets to the reusable workflows that mint an App token ([#4](https://github.com/DEFRA/ai-platform-workflows/issues/4)) ([f17c8b4](https://github.com/DEFRA/ai-platform-workflows/commit/f17c8b47abfd0a5d13c0e442eae8ad8bd92c80de))

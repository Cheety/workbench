# Changelog

## [0.2.1](https://github.com/Cheety/workbench/compare/v0.2.0...v0.2.1) (2026-12-15)


### Bug Fixes

* **core:** check a take-back of a queued update against the replaced artifact ([23f011f](https://github.com/Cheety/workbench/commit/23f011f5881db3a6bd75cbdd3f4913f55e164e15))
* **core:** reject request bodies that are not UTF-8 with 400 invalid_input ([368c834](https://github.com/Cheety/workbench/commit/368c834483fb6d69923d6559b745a7df1a10ff53))
* **core:** take back only a queued update when downgrading to the version it replaces ([d589c4f](https://github.com/Cheety/workbench/commit/d589c4f10c75ce28808d551abb83cf4dc407cd13))
* **core:** take back only a queued update when downgrading to the version it replaces ([fedbeb5](https://github.com/Cheety/workbench/commit/fedbeb53dc5e9d6277fb78f628f211df55c197be)), closes [#221](https://github.com/Cheety/workbench/issues/221)
* **core:** wrap the button labels of the keyboard shortcuts dialog ([34e8cde](https://github.com/Cheety/workbench/commit/34e8cded9a9d1eda005f5d50a57823c9d38e2159))
* **core:** wrap the button labels of the keyboard shortcuts dialog ([038e90b](https://github.com/Cheety/workbench/commit/038e90be2a2485e43f0ab8554124d6fff5dd146e)), closes [#219](https://github.com/Cheety/workbench/issues/219)

## [0.2.0](https://github.com/Cheety/workbench/compare/v0.1.0...v0.2.0) (2026-12-15)


### Features

* **core:** keep documents, shortcuts, override approvals and deliveries in snapshots ([a0c9968](https://github.com/Cheety/workbench/commit/a0c996801d85c3b429089cf50226cf602c88b6fa))
* **core:** keep documents, shortcuts, override approvals and deliveries in snapshots ([cd3f88e](https://github.com/Cheety/workbench/commit/cd3f88edc23b0339266ed676f68200d18125654b)), closes [#173](https://github.com/Cheety/workbench/issues/173)
* **core:** keep single plugins of a worker Job-Klasse in the main process with MAIN_PLUGINS ([8c007cc](https://github.com/Cheety/workbench/commit/8c007cc27bb6a0f59227381f0d161f3ddb62bb6f)), closes [#174](https://github.com/Cheety/workbench/issues/174)
* **core:** MAIN_PLUGINS hält einzelne Plugins einer Worker-Klasse im Hauptprozess ([ef338bd](https://github.com/Cheety/workbench/commit/ef338bd96193aaa451930c032161d186be14e749))
* **core:** name optional dependencies when activating a plugin ([1b0ff60](https://github.com/Cheety/workbench/commit/1b0ff60ca4e94948235d00c5409f66937dde15a1))
* **core:** name optional dependencies when activating a plugin ([87f77b5](https://github.com/Cheety/workbench/commit/87f77b532930d5d1f4989dba06d13d5947f35318)), closes [#180](https://github.com/Cheety/workbench/issues/180)
* **core:** show optional dependencies after activating a plugin ([be03485](https://github.com/Cheety/workbench/commit/be03485c7f31b8566d8396257f33a25fa62996a2)), closes [#180](https://github.com/Cheety/workbench/issues/180)


### Bug Fixes

* **core:** bring open collab documents to a restored Snapshot ([78ea3ce](https://github.com/Cheety/workbench/commit/78ea3ce9d8c382ccd16eaf6d6ea9431b7a52eb06))
* **core:** check the workbench range of a Snapshot before a downgrade ([b9b07b7](https://github.com/Cheety/workbench/commit/b9b07b70b3fc9eca46fc10969a66fc072592f25e))
* **core:** check the workbench range of a Snapshot before a downgrade ([dabbc4c](https://github.com/Cheety/workbench/commit/dabbc4cefae7065cdaad555a894ca6ba7b007a97)), closes [#209](https://github.com/Cheety/workbench/issues/209)
* **core:** confirm activation without promising a restart when none is pending ([b184690](https://github.com/Cheety/workbench/commit/b1846903028656e376fc5b93f9156f1cd8712b03))
* **core:** confirm activation without promising a restart when none is pending ([e5d3af3](https://github.com/Cheety/workbench/commit/e5d3af3620d1c9676fb40eeb190f6d7a489a34a5)), closes [#200](https://github.com/Cheety/workbench/issues/200)
* **core:** hash passwords of test users at the smallest Argon2id cost ([b090d32](https://github.com/Cheety/workbench/commit/b090d323786722e81884dd3d27d382b04585506a))
* **core:** hash passwords of test users at the smallest Argon2id cost ([9165201](https://github.com/Cheety/workbench/commit/9165201ec65f8394af311646a91a5c39c305cd88)), closes [#191](https://github.com/Cheety/workbench/issues/191)
* **core:** keep the workspace select inside the layout bar ([c736df5](https://github.com/Cheety/workbench/commit/c736df59e1b118f9d1f9e52f5ce2e0c47475b7ec))
* **core:** name the plugin when its Snapshot artifact is invalid ([8bce1ee](https://github.com/Cheety/workbench/commit/8bce1ee49b910ec415c3542b75618b19354de585))
* **core:** reject sources offering a version that is not SemVer ([904a532](https://github.com/Cheety/workbench/commit/904a532b220d98b506beb6f4571c13b03990c48a))
* **core:** reject sources offering a version that is not SemVer ([2dce83e](https://github.com/Cheety/workbench/commit/2dce83ef9758692bc32d0b7cf320f4dbec157366)), closes [#210](https://github.com/Cheety/workbench/issues/210)
* **core:** wrap a long workspace layout name in the layout bar ([db822de](https://github.com/Cheety/workbench/commit/db822de1f40a318a9f1963fb6e251b23afd0cdd4))
* **core:** wrap a long workspace layout name in the publication confirmation ([7b5836b](https://github.com/Cheety/workbench/commit/7b5836bcd9a8c6d229e0f4bcb2156627e62722cf))
* **default-layout:** fit the shell into viewports from 320 px ([39392b3](https://github.com/Cheety/workbench/commit/39392b3769a44111369352cbfc5e240c0e21284f))
* **default-layout:** fit the shell into viewports from 320 px ([130b63f](https://github.com/Cheety/workbench/commit/130b63f7b3b047d413b70f5131e5257af87510f8)), closes [#192](https://github.com/Cheety/workbench/issues/192)
* **default-layout:** let the view list scroll inside the navigation below md ([0f3ea76](https://github.com/Cheety/workbench/commit/0f3ea762e487b9966307f5d34c1576443ad7d6f4))
* **default-layout:** wrap a long user name in the footer ([a318bae](https://github.com/Cheety/workbench/commit/a318baee914ae69523d44a8f24113cc7dc82c43e))
* **ui:** let the stacked shell grow below md so each region stays usable (WCAG 1.4.10) ([56c1ae5](https://github.com/Cheety/workbench/commit/56c1ae5b7fedaddd11c18deabcb5c0e4781d5aee))

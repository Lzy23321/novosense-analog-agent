# novosense-sim

The DSH host runs `spectre_run` and `pdk_netlist_gen` with the site's EDA environment. Configure the setup script with `NOVOSENSE_EDA_ENV_SCRIPT`.

Sessions can write to the current project's simulation directory, the shared per-user `scratch` directory and the Virtuoso Bridge cache. OCEAN and si work in a separate private host directory. Successful PDK jobs publish `netlist.scs` and `cdf_report.tsv` to the project's simulation directory.

Spectre runs up to eight jobs concurrently by default. Set `NOVOSENSE_SPECTRE_MAX_CONCURRENCY` to change that limit. The default wall-clock timeout is unlimited. A positive `NOVOSENSE_SPECTRE_MAX_TIMEOUT_SEC` sets a site ceiling. For a long silent solve, pass `stall_timeout_sec: 0` to disable the inactivity watchdog.

A successful Spectre run requires non-empty waveform output. For multi-point jobs, `point_states` stays `unverified` until an engineer or a post-processing step checks each point's waveforms and measurements.

File-based Spectre decks may be up to 512 MiB. Relative includes resolve from the source deck directory. Each `run.json` records the Spectre arguments, site environment script, and static fingerprints for up to two levels of include files. The scan samples up to 64 references and reads up to 1 MiB per file. Oversized dependencies have status `unreadable` and a null hash. Diagnostic counts include repeated log messages, with distinct samples and the path to the full log.

Request up to 50 devices in each `pdk_netlist_gen` call. When the device or clamp summary is truncated, use `netlist_path` for complete instance lines and `report_path` for the CDF readbacks.

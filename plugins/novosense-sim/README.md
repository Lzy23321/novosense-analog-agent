# novosense-sim

The DSH host runs `spectre_run` and `pdk_netlist_gen` with the site's EDA environment. Configure the setup script with `NOVOSENSE_EDA_ENV_SCRIPT`.

Sessions can write to the current project's simulation directory, the shared per-user `scratch` directory and the Virtuoso Bridge cache. OCEAN and si work in a separate private host directory. Successful PDK jobs publish `netlist.scs` and `cdf_report.tsv` to the project's simulation directory.

Spectre runs up to eight jobs concurrently by default. Set `NOVOSENSE_SPECTRE_MAX_CONCURRENCY` to change that limit. The default wall-clock timeout is unlimited. A positive `NOVOSENSE_SPECTRE_MAX_TIMEOUT_SEC` sets a site ceiling. For a long silent solve, pass `stall_timeout_sec: 0` to disable the inactivity watchdog.

A successful Spectre run requires non-empty waveform output. For multi-point jobs, `point_states` stays `unverified` until an engineer or a post-processing step checks each point's waveforms and measurements.

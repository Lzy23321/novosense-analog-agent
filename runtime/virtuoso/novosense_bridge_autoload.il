procedure(nsBridgeQuote(value)
    let((quoted character)
        quoted = "'"
        for(position 1 strlen(value)
            character = substring(value position 1)
            quoted = strcat(quoted if(character == "'" "'\\''" character))
        )
        strcat(quoted "'")
    )
)

procedure(nsBridgeRunning()
    boundp('RBIpc) && RBIpc != 'unbound && ipcIsAliveProcess(RBIpc)
)

procedure(nsBridgeHelper(command)
    let((child output chunk)
        child = ipcBeginProcess(command)
        output = ""
        while(chunk = ipcReadProcess(child 8)
            output = strcat(output chunk)
        )
        ipcWait(child 30 1)
        when(ipcIsAliveProcess(child)
            ipcKillProcess(child)
            error("Virtuoso registry helper timed out")
        )
        unless(ipcGetExitStatus(child) == 0
            error("Virtuoso registry helper failed: %s" output)
        )
        output
    )
)

procedure(nsBridgeUnregister()
    when(boundp('nsBridgeCleanupCommand) && nsBridgeCleanupCommand
        unless(errset(nsBridgeHelper(nsBridgeCleanupCommand) t)
            printf("[Novosense] Registry cleanup deferred to stale PID pruning.\n")
        )
        nsBridgeCleanupCommand = nil
    )
    t
)

procedure(nsBridgeLaunch()
    let((base python helper cwd library display logPath kind command output fields values
         skillPath daemonPath pythonPath required)
        base = getShellEnvVar("NOVOSENSE_BASE_DIR")
        unless(base && strlen(base) > 0
            base = pcreReplace(pcreCompile("/runtime/virtuoso/[^/]+$")
                               simplifyFilename(get_filename(piport)) "" 1)
        )
        python = strcat(base "/runtime/python/bin/python3")
        unless(isFile(python) python = "python3")
        helper = strcat("/usr/bin/env -u LD_LIBRARY_PATH -u LD_PRELOAD /usr/bin/timeout -k 1 7 "
                        nsBridgeQuote(python) " -I -B -m virtuoso_bridge.novosense_registry")
        cwd = getWorkingDir()
        library = ddGetForcedLib()
        unless(library && strlen(library) > 0
            library = strcat(cwd "/cds.lib")
            unless(isReadable(library) library = nil)
        )
        display = getShellEnvVar("DISPLAY")
        logPath = getShellEnvVar("CDS_LOG")
        unless(logPath && strlen(logPath) > 0 logPath = simplifyFilename("~/CDS.log"))
        kind = getShellEnvVar("RB_INSTANCE_KIND")
        unless(kind && strlen(kind) > 0 kind = "gui")
        command = sprintf(nil "%s prepare --skill --pid %d --kind=%s --cwd=%s --cds-log=%s"
                          helper ipcGetPid() nsBridgeQuote(kind) nsBridgeQuote(cwd) nsBridgeQuote(logPath))
        when(library command = strcat(command " --cds-lib=" nsBridgeQuote(library)))
        when(display command = strcat(command " --display=" nsBridgeQuote(display)))
        nsBridgeCleanupCommand = sprintf(nil "%s unregister --pid %d" helper ipcGetPid())
        output = nsBridgeHelper(command)
        values = makeTable('nsBridgeSettings nil)
        foreach(line parseString(output "\r\n")
            fields = parseString(line "=" t)
            when(cdr(fields) values[car(fields)] = buildString(cdr(fields) "="))
        )
        required = list("RB_PORT_OVERRIDE" "RB_PORT" "RB_IDENTITY_PATH" "RB_LOG_PATH"
                        "RB_DAEMON_PATH" "RB_PYTHON_PATH")
        skillPath = values["RB_SKILL_PATH"]
        daemonPath = values["RB_DAEMON_PATH"]
        pythonPath = values["RB_PYTHON_PATH"]
        unless(skillPath && isReadable(skillPath) && daemonPath && isReadable(daemonPath)
               && pythonPath && isFile(pythonPath)
            error("Missing packaged Virtuoso bridge resources")
        )
        foreach(key required
            unless(values[key] && setShellEnvVar(key values[key])
                error("Missing or invalid registry setting: %s" key)
            )
        )
        setShellEnvVar("RB_LISTEN_ALL" "0")
        setShellEnvVar("RB_LOG_ENABLED" if(getShellEnvVar("RB_LOG_ENABLED") == "1" "1" "0"))
        unless(boundp('nsBridgeExitInstalled) && nsBridgeExitInstalled
            nsBridgeExitInstalled = regExitBefore('nsBridgeUnregister)
        )
        load(skillPath)
        unless(nsBridgeRunning() RBStart())
        unless(nsBridgeRunning() error("Bridge daemon failed to launch"))
        t
    )
)

unless(errset(
    if(nsBridgeRunning() then
        printf("[Novosense] Bridge already running.\n")
    else
        unless(errset(nsBridgeLaunch() t)
            nsBridgeUnregister()
            printf("[Novosense] Bridge unavailable; continuing Virtuoso startup.\n")
        )
    ) t)
    printf("[Novosense] Skipping bridge autoload.\n")
)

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

procedure(nsBridgeHelperPrefix()
    let((base python)
        base = getShellEnvVar("NOVOSENSE_BASE_DIR")
        unless(base && strlen(base) > 0
            base = pcreReplace(pcreCompile("/runtime/virtuoso/[^/]+$")
                               simplifyFilename(get_filename(piport)) "" 1)
        )
        python = strcat(base "/runtime/python/bin/python3")
        unless(isFile(python) python = "python3")
        strcat("/usr/bin/env -u LD_LIBRARY_PATH -u LD_PRELOAD /usr/bin/timeout -k 1 7 "
               nsBridgeQuote(python) " -I -B -m virtuoso_bridge.novosense_registry")
    )
)

procedure(nsBridgeBuildPrepareCommand(helper subcommand extraArgs)
    let((cwd library display logPath kind command)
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
        command = sprintf(nil "%s %s --pid %d --kind=%s --cwd=%s --cds-log=%s"
                          helper subcommand ipcGetPid() nsBridgeQuote(kind) nsBridgeQuote(cwd) nsBridgeQuote(logPath))
        when(library command = strcat(command " --cds-lib=" nsBridgeQuote(library)))
        when(display command = strcat(command " --display=" nsBridgeQuote(display)))
        when(extraArgs && strlen(extraArgs) > 0 command = strcat(command " " extraArgs))
        command
    )
)

procedure(nsBridgeCurrentPort()
    let((port raw)
        port = nil
        when(boundp('RBPort) && fixp(RBPort) && RBPort >= 1024 && RBPort <= 65535
            port = RBPort
        )
        unless(port
            raw = getShellEnvVar("RB_PORT_OVERRIDE")
            unless(raw && strlen(raw) > 0 raw = getShellEnvVar("RB_PORT"))
            when(raw && strlen(raw) > 0
                port = atoi(raw)
                unless(fixp(port) && port >= 1024 && port <= 65535 port = nil)
            )
        )
        port
    )
)

procedure(nsBridgeRefreshRegistry()
    let((helper port extra identityPath command)
        helper = nsBridgeHelperPrefix()
        port = nsBridgeCurrentPort()
        when(port
            extra = sprintf(nil "--port %d" port)
            identityPath = nil
            when(boundp('RBIdentityPath) && stringp(RBIdentityPath) && strlen(RBIdentityPath) > 0
                identityPath = RBIdentityPath
            )
            unless(identityPath
                identityPath = getShellEnvVar("RB_IDENTITY_PATH")
            )
            when(identityPath && strlen(identityPath) > 0
                extra = strcat(extra " --identity-path=" nsBridgeQuote(identityPath))
            )
            command = nsBridgeBuildPrepareCommand(helper "prepare --json" extra)
            nsBridgeCleanupCommand = sprintf(nil "%s unregister --pid %d" helper ipcGetPid())
            nsBridgeHelper(command)
            unless(boundp('nsBridgeExitInstalled) && nsBridgeExitInstalled
                nsBridgeExitInstalled = regExitBefore('nsBridgeUnregister)
            )
        )
        t
    )
)

procedure(nsBridgeLaunch()
    let((helper command output fields values skillPath daemonPath pythonPath required)
        helper = nsBridgeHelperPrefix()
        command = nsBridgeBuildPrepareCommand(helper "prepare --skill" nil)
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
        unless(errset(nsBridgeRefreshRegistry() t)
            printf("[Novosense] Bridge already running; registry refresh skipped.\n")
        )
        printf("[Novosense] Bridge already running.\n")
    else
        unless(errset(nsBridgeLaunch() t)
            nsBridgeUnregister()
            printf("[Novosense] Bridge unavailable; continuing Virtuoso startup.\n")
        )
    ) t)
    printf("[Novosense] Skipping bridge autoload.\n")
)

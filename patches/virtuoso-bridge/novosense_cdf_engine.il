; Novosense Shared PDK-Agnostic CDF Parameter Engine (SKILL)
; Single source of truth used by BOTH:
;   1. Packaged virtuoso_bridge (live Virtuoso GUI: params.py, editor.py, manifest.py)
;   2. plugins/novosense-sim (headless OCEAN: pdk-netlist.il)
;
; Honors Cadence IC6.1.8 / IC23.1 / IC26.1 official CDF contracts:
;   - Effective instance CDF starting point: cdfGetInstCDF(inst)
;   - Pre-validation of parameter names & types (never silently writes bogus OA props)
;   - Ordered per-parameter set + immediate callback execution (preserves entryMode -> value order)
;   - Effective formInitProc(instCdf) and doneProc(inst) hook signatures
;   - Non-swallowing errset(progn(... t) t) so valid nil returns succeed while real errors surface
;   - Fresh post-apply readback diff (before / after / changed) without mutating master Cell CDF

procedure(nsCdfCleanText(val)
  let((s)
    s = cond(
      (stringp(val) val)
      (val == nil "")
      (val == t "t")
      (t sprintf(nil "%L" val))
    )
    pcreReplace(pcreCompile("[\\t\\r\\n]+") s " " 0)
  )
)

procedure(nsCdfTrim(s)
  let((r)
    r = if(stringp(s) s "")
    r = pcreReplace(pcreCompile("^[ \\t\\r\\n]+") r "" 0)
    pcreReplace(pcreCompile("[ \\t\\r\\n]+$") r "" 0)
  )
)

procedure(nsCdfClassifyError(errMsg)
  let((low)
    low = lowerCase(if(stringp(errMsg) errMsg ""))
    if(
      rexMatchp("higetcurrentform" low)
      || rexMatchp("cdfgform" low)
      || rexMatchp("hidisplayform" low)
      || rexMatchp("hicreateform" low)
      then "requires_gui"
      else "callback_failed"
    )
  )
)

procedure(nsCdfSnapshot(instCdf)
  let((rows p ptype)
    rows = nil
    when(instCdf
      foreach(p instCdf~>parameters
        when(p && p->name
          ptype = if(stringp(p->paramType) p->paramType "string")
          rows = cons(list(p->name ptype nsCdfCleanText(p->value)) rows)
        )
      )
    )
    reverse(rows)
  )
)

procedure(nsCdfEffectiveHooks(inst)
  let((ddCell effCdf baseCdf initProc doneProc)
    ddCell = ddGetObj(inst~>libName inst~>cellName)
    effCdf = if(ddCell cdfGetCellCDF(ddCell) nil)
    baseCdf = if(inst~>master && inst~>master~>cell cdfGetBaseCellCDF(inst~>master~>cell) nil)
    initProc = nil
    doneProc = nil
    when(effCdf && effCdf->formInitProc && effCdf->formInitProc != ""
      initProc = effCdf->formInitProc
    )
    when((null(initProc) || initProc == "") && baseCdf && baseCdf->formInitProc && baseCdf->formInitProc != ""
      initProc = baseCdf->formInitProc
    )
    when(effCdf && effCdf->doneProc && effCdf->doneProc != ""
      doneProc = effCdf->doneProc
    )
    when((null(doneProc) || doneProc == "") && baseCdf && baseCdf->doneProc && baseCdf->doneProc != ""
      doneProc = baseCdf->doneProc
    )
    list(initProc doneProc)
  )
)

procedure(nsCdfInvokeHook(hookSpec argObj)
  let((trimmed sym res)
    cond(
      (null(hookSpec) || hookSpec == ""
        list(t nil)
      )
      (symbolp(hookSpec)
        if(isCallable(hookSpec) then
          res = errset(progn(funcall(hookSpec argObj) t) t)
          if(res list(t nil) list(nil nsCdfCleanText(errset.errset)))
        else
          list(nil sprintf(nil "CDF hook symbol is not callable: %s" hookSpec))
        )
      )
      (stringp(hookSpec)
        trimmed = nsCdfTrim(hookSpec)
        if(trimmed == "" then
          list(t nil)
        else
          if(rexMatchp("(" trimmed) then
            res = errset(progn(evalstring(trimmed) t) t)
            if(res list(t nil) list(nil nsCdfCleanText(errset.errset)))
          else
            sym = stringToSymbol(trimmed)
            if(isCallable(sym) then
              res = errset(progn(funcall(sym argObj) t) t)
              if(res list(t nil) list(nil nsCdfCleanText(errset.errset)))
            else
              list(nil sprintf(nil "CDF hook function is not callable: %s" trimmed))
            )
          )
        )
      )
      (t
        list(nil sprintf(nil "Unsupported CDF hook specification: %L" hookSpec))
      )
    )
  )
)

procedure(nsCdfValidateAndConvert(param rawVal)
  let((ptype s low)
    ptype = if(stringp(param->paramType) param->paramType "string")
    cond(
      (ptype == "int"
        cond(
          (fixp(rawVal) list(t rawVal))
          (floatp(rawVal) && rawVal == float(fix(rawVal)) list(t fix(rawVal)))
          (stringp(rawVal) && pcreMatchp("^[+-]?[0-9]+$" nsCdfTrim(rawVal))
            list(t atoi(nsCdfTrim(rawVal)))
          )
          (t list(nil sprintf(nil "Invalid int value for CDF parameter %s: %L" param->name rawVal)))
        )
      )
      (ptype == "float"
        cond(
          (numberp(rawVal) list(t float(rawVal)))
          (stringp(rawVal) && pcreMatchp("^[+-]?([0-9]+(\\.[0-9]*)?|\\.[0-9]+)([eE][+-]?[0-9]+)?$" nsCdfTrim(rawVal))
            list(t atof(nsCdfTrim(rawVal)))
          )
          (t list(nil sprintf(nil "Invalid float value for CDF parameter %s: %L" param->name rawVal)))
        )
      )
      (ptype == "boolean"
        cond(
          (rawVal == t list(t t))
          (rawVal == nil list(t nil))
          (stringp(rawVal)
            low = lowerCase(nsCdfTrim(rawVal))
            cond(
              (member(low '("t" "true" "1" "yes")) list(t t))
              (member(low '("nil" "false" "0" "no")) list(t nil))
              (t list(nil sprintf(nil "Invalid boolean value for CDF parameter %s: %L" param->name rawVal)))
            )
          )
          (t list(nil sprintf(nil "Invalid boolean value for CDF parameter %s: %L" param->name rawVal)))
        )
      )
      (ptype == "radio" || ptype == "cyclic"
        s = if(stringp(rawVal) rawVal sprintf(nil "%L" rawVal))
        if(listp(param->choices) && param->choices && !member(s param->choices) then
          list(nil sprintf(nil "Invalid %s value for CDF parameter %s: %s (choices: %L)" ptype param->name s param->choices))
        else
          list(t s)
        )
      )
      (t
        list(t if(stringp(rawVal) rawVal sprintf(nil "%L" rawVal)))
      )
    )
  )
)

procedure(nsCdfMakeResult(ok status stage paramName errMsg unknownList validParams beforeSnap afterSnap changedList @optional (requestedKeys nil))
  list(nil
    'ok ok
    'status status
    'stage stage
    'param paramName
    'error errMsg
    'unknown unknownList
    'validParams validParams
    'before beforeSnap
    'after afterSnap
    'changed changedList
    'requested requestedKeys
  )
)

procedure(nsCdfDiffSnapshots(beforeSnap afterSnap)
  let((beforeTbl changed row name afterVal beforeVal)
    beforeTbl = makeTable("nsCdfBefore" nil)
    foreach(row beforeSnap
      beforeTbl[car(row)] = caddr(row)
    )
    changed = nil
    foreach(row afterSnap
      name = car(row)
      afterVal = caddr(row)
      beforeVal = beforeTbl[name]
      when(beforeVal != afterVal
        changed = cons(list(name if(beforeVal beforeVal "") afterVal) changed)
      )
    )
    reverse(changed)
  )
)

procedure(nsCdfApplyOrdered(inst orderedPairs)
  let((instCdf requestedKeys beforeSnap validParams unknown hooks initHook doneHook
       hookRes failedStatus failedStage failedParam failedErr
       afterCdf afterSnap changedList)
    instCdf = cdfGetInstCDF(inst)
    requestedKeys = foreach(mapcar pair orderedPairs car(pair))
    if(null(instCdf) then
      nsCdfMakeResult(nil "no_cdf" "init" "" "Instance has no CDF" nil nil nil nil nil requestedKeys)
    else
      ; Fast O(k) precheck on requested keys only before taking any full snapshot.
      unknown = nil
      foreach(pair orderedPairs
        unless(cdfFindParamByName(instCdf car(pair))
          unknown = cons(car(pair) unknown)
        )
      )
      unknown = reverse(unknown)
      if(unknown then
        validParams = foreach(mapcar p instCdf~>parameters list(p~>name p~>paramType))
        nsCdfMakeResult(
          nil "unknown_param" "precheck" car(unknown)
          sprintf(nil "Unknown CDF parameter(s) on %s/%s: %L" inst~>libName inst~>cellName unknown)
          unknown validParams nil nil nil requestedKeys
        )
      else
        beforeSnap = nsCdfSnapshot(instCdf)
        hooks = nsCdfEffectiveHooks(inst)
        initHook = car(hooks)
        doneHook = cadr(hooks)
        failedStatus = nil
        failedStage = ""
        failedParam = ""
        failedErr = ""

        let((cdfgData cdfgForm)
          cdfgData = instCdf
          cdfgForm = nil
          hookRes = nsCdfInvokeHook(initHook instCdf)
          unless(car(hookRes)
            failedErr = cadr(hookRes)
            failedStatus = nsCdfClassifyError(failedErr)
            failedStage = "formInitProc"
          )

          when(null(failedStatus)
            foreach(pair orderedPairs
              when(null(failedStatus)
                let((key rawVal param conv cb cbRes)
                  key = car(pair)
                  rawVal = cadr(pair)
                  param = cdfFindParamByName(instCdf key)
                  if(null(param) then
                    failedStatus = "unknown_param"
                    failedStage = "apply"
                    failedParam = key
                    failedErr = sprintf(nil "CDF parameter disappeared after formInitProc: %s" key)
                  else
                    conv = nsCdfValidateAndConvert(param rawVal)
                    if(null(car(conv)) then
                      failedStatus = "type_error"
                      failedStage = "validate"
                      failedParam = key
                      failedErr = cadr(conv)
                    else
                      param->value = cadr(conv)
                      cb = param->callback
                      when(stringp(cb) && strlen(nsCdfTrim(cb)) > 0
                        cbRes = errset(progn(evalstring(cb) t) t)
                        unless(cbRes
                          failedErr = nsCdfCleanText(errset.errset)
                          failedStatus = nsCdfClassifyError(failedErr)
                          failedStage = "callback"
                          failedParam = key
                        )
                      )
                    )
                  )
                )
              )
            )
          )

          when(null(failedStatus)
            ; Official Cadence contract: doneProc receives the modified instance (dbId), not instCdf.
            hookRes = nsCdfInvokeHook(doneHook inst)
            unless(car(hookRes)
              failedErr = cadr(hookRes)
              failedStatus = nsCdfClassifyError(failedErr)
              failedStage = "doneProc"
            )
          )
        )

        afterCdf = cdfGetInstCDF(inst)
        afterSnap = nsCdfSnapshot(afterCdf)
        changedList = nsCdfDiffSnapshots(beforeSnap afterSnap)
        if(failedStatus then
          when(failedStatus == "unknown_param"
            validParams = foreach(mapcar p afterCdf~>parameters list(p~>name p~>paramType))
          )
          nsCdfMakeResult(nil failedStatus failedStage failedParam failedErr nil validParams beforeSnap afterSnap changedList requestedKeys)
        else
          nsCdfMakeResult(t "ok" "done" "" "" nil nil beforeSnap afterSnap changedList requestedKeys)
        )
      )
    )
  )
)

procedure(nsCdfFormatResultString(res)
  let((lines u vp row keepTbl k)
    ; Keep wire payload compact on high-parameter PDKs (e.g. 500-1000+ CDF params):
    ; - VALID is serialized only on unknown_param errors.
    ; - BEFORE/AFTER are serialized only for requested + changed parameters.
    keepTbl = makeTable("nsCdfKeep" nil)
    foreach(k res->requested
      when(stringp(k)
        keepTbl[k] = t
      )
    )
    foreach(row res->changed
      keepTbl[car(row)] = t
    )

    lines = list(
      sprintf(nil "OK\t%s" if(res->ok "1" "0"))
      sprintf(nil "STATUS\t%s" nsCdfCleanText(res->status))
      sprintf(nil "STAGE\t%s" nsCdfCleanText(res->stage))
      sprintf(nil "PARAM\t%s" nsCdfCleanText(res->param))
      sprintf(nil "ERROR\t%s" nsCdfCleanText(res->error))
    )
    foreach(u res->unknown
      lines = cons(sprintf(nil "UNKNOWN\t%s" nsCdfCleanText(u)) lines)
    )
    when(res->unknown || res->status == "unknown_param"
      foreach(vp res->validParams
        lines = cons(sprintf(nil "VALID\t%s\t%s" nsCdfCleanText(car(vp)) nsCdfCleanText(cadr(vp))) lines)
      )
    )
    foreach(row res->before
      when(keepTbl[car(row)]
        lines = cons(sprintf(nil "BEFORE\t%s\t%s\t%s" nsCdfCleanText(car(row)) nsCdfCleanText(cadr(row)) nsCdfCleanText(caddr(row))) lines)
      )
    )
    foreach(row res->after
      when(keepTbl[car(row)]
        lines = cons(sprintf(nil "AFTER\t%s\t%s\t%s" nsCdfCleanText(car(row)) nsCdfCleanText(cadr(row)) nsCdfCleanText(caddr(row))) lines)
      )
    )
    foreach(row res->changed
      lines = cons(sprintf(nil "CHANGED\t%s\t%s\t%s" nsCdfCleanText(car(row)) nsCdfCleanText(cadr(row)) nsCdfCleanText(caddr(row))) lines)
    )
    buildString(reverse(lines) "\n")
  )
)

procedure(nsCdfApplyOnCellView(lib cell view instName orderedPairs doCheckSave)
  let((cv inst res)
    cv = dbOpenCellViewByType(lib cell view "schematic" "a")
    if(null(cv) then
      nsCdfFormatResultString(
        nsCdfMakeResult(nil "failed" "open" "" sprintf(nil "Failed to open cellview %s/%s/%s for append" lib cell view) nil nil nil nil nil)
      )
    else
      inst = car(setof(x cv~>instances x~>name == instName))
      if(null(inst) then
        nsCdfFormatResultString(
          nsCdfMakeResult(nil "failed" "lookup" instName sprintf(nil "Instance not found: %s in %s/%s/%s" instName lib cell view) nil nil nil nil nil)
        )
      else
        res = nsCdfApplyOrdered(inst orderedPairs)
        when(res->ok && doCheckSave
          schCheck(cv)
          dbSave(cv)
        )
        nsCdfFormatResultString(res)
      )
    )
  )
)

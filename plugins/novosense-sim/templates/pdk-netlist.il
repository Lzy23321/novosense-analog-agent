; Stateless SKILL helper loaded once per OCEAN worker.
; Protocol: every job call emits one sentinel line:
;   __NS_OK__ <token>
;   __NS_ERR__ <token> <message>

procedure(nsPdkCleanField(val)
  let((s)
    s = cond(
      (stringp(val) val)
      (val == nil "")
      (val == t "t")
      (t sprintf(nil "%L" val))
    )
    s = pcreReplace(pcreCompile("[\\t\\r\\n]+") s " " 0)
    s
  )
)

procedure(nsPdkInvokeProc(procSpec instCdf)
  when(procSpec && procSpec != ""
    cond(
      (stringp(procSpec)
        if(rexMatchp("(" procSpec) then
          evalstring(procSpec)
        else
          funcall(stringToSymbol(procSpec) instCdf)
        )
      )
      (symbolp(procSpec)
        funcall(procSpec instCdf)
      )
      (t
        funcall(procSpec instCdf)
      )
    )
  )
)

procedure(nsPdkConvertVal(paramType rawVal)
  cond(
    (paramType == "int"
      if(numberp(rawVal) then fix(rawVal) else atoi(sprintf(nil "%s" rawVal)))
    )
    (paramType == "float"
      if(numberp(rawVal) then float(rawVal) else atof(sprintf(nil "%s" rawVal)))
    )
    (paramType == "boolean"
      let((low)
        low = lowerCase(sprintf(nil "%s" rawVal))
        if(member(low '("t" "true" "1" "yes")) t nil)
      )
    )
    (t
      if(stringp(rawVal) then rawVal else sprintf(nil "%L" rawVal))
    )
  )
)

procedure(nsPdkApplyParam(instCdf inst key rawVal)
  let((param cb)
    param = cdfFindParamByName(instCdf key)
    if(param then
      param->value = nsPdkConvertVal(param->paramType rawVal)
      cb = param->callback
      when(stringp(cb) && strlen(cb) > 0
        evalstring(cb)
      )
    else
      dbReplaceProp(inst key "string" sprintf(nil "%s" rawVal))
    )
  )
)

procedure(nsPdkConnectPin(cv inst term netName)
  let((pin fig bbox pt wire p2)
    pin = car(term~>pins)
    fig = pin && car(pin~>figs)
    if(fig then
      bbox = dbTransformBBox(fig~>bBox inst~>transform)
      pt = list((caar(bbox) + caadr(bbox)) / 2.0 (cadar(bbox) + cadadr(bbox)) / 2.0)
      p2 = list(car(pt) + 0.0125 cadr(pt))
      wire = car(schCreateWire(cv "draw" "direct" list(pt p2) 0.0125 0.0125 0.0))
      if(wire then
        schCreateWireLabel(cv wire pt netName "centerCenter" "R0" "stick" 0.02 nil)
      else
        dbCreateInstTerm(dbMakeNet(cv netName) inst term)
      )
    else
      dbCreateInstTerm(dbMakeNet(cv netName) inst term)
    )
  )
)

procedure(nsPdkWriteReport(port instName instCdf inst requestedKeys)
  let((seen keys key param prop valStr ptype)
    seen = makeTable("nsSeen" nil)
    keys = append(requestedKeys '("model" "w" "l" "fw" "fingers" "nf" "m" "simW" "simM" "as" "ad" "ps" "pd" "nrs" "nrd"))
    foreach(key keys
      unless(seen[key]
        seen[key] = t
        param = cdfFindParamByName(instCdf key)
        if(param then
          ptype = if(stringp(param->paramType) param->paramType "string")
          valStr = nsPdkCleanField(param->value)
          fprintf(port "DEV\t%s\t%s\t%s\t%s\n" instName key ptype valStr)
        else
          prop = dbFindProp(inst key)
          when(prop
            fprintf(port "DEV\t%s\t%s\tprop\t%s\n" instName key nsPdkCleanField(prop~>value))
          )
        )
      )
    )
  )
)

procedure(nsPdkRunJob(libName libPath cellName devices reportFile token)
  let((res cv openedMasters port xPos)
    cv = nil
    openedMasters = nil
    port = nil
    xPos = 0.0
    res = errset(
      progn(
        unless(ddGetObj(libName)
          unless(ddCreateLib(libName libPath)
            error("Failed to create scratch library %s at %s" libName libPath)
          )
        )
        cv = dbOpenCellViewByType(libName cellName "schematic" "schematic" "w")
        unless(cv
          error("Failed to open schematic %s/%s for write" libName cellName)
        )
        port = outfile(reportFile "w")
        unless(port
          error("Failed to open report file %s" reportFile)
        )
        foreach(dev devices
          let((instName masterLib masterCell masterView params pinNets master inst baseCdf instCdf reqKeys)
            instName = nth(0 dev)
            masterLib = nth(1 dev)
            masterCell = nth(2 dev)
            masterView = nth(3 dev)
            params = nth(4 dev)
            pinNets = nth(5 dev)
            master = dbOpenCellViewByType(masterLib masterCell masterView nil "r")
            unless(master
              error("Master cellview not found: %s/%s/%s" masterLib masterCell masterView)
            )
            openedMasters = cons(master openedMasters)
            inst = dbCreateInst(cv master instName list(xPos 0.0) "R0")
            xPos = xPos + 4.0
            unless(inst
              error("Failed to instantiate %s (%s/%s/%s)" instName masterLib masterCell masterView)
            )
            foreach(term master~>terminals
              let((tname pair netName)
                tname = term~>name
                pair = assoc(tname pinNets)
                netName = if(pair then if(cadr(pair) == "0" then "gnd!" else cadr(pair)) else sprintf(nil "%s_%s" instName tname))
                nsPdkConnectPin(cv inst term netName)
              )
            )
            baseCdf = cdfGetBaseCellCDF(master~>cell)
            instCdf = cdfGetInstCDF(inst)
            reqKeys = nil
            let((cdfgData cdfgForm)
              cdfgData = instCdf
              cdfgForm = nil
              when(baseCdf
                nsPdkInvokeProc(baseCdf->formInitProc instCdf)
              )
              foreach(pair params
                reqKeys = cons(car(pair) reqKeys)
                nsPdkApplyParam(instCdf inst car(pair) cadr(pair))
              )
              when(baseCdf
                nsPdkInvokeProc(baseCdf->doneProc instCdf)
              )
            )
            nsPdkWriteReport(port instName instCdf inst reverse(reqKeys))
          )
        )
        close(port)
        port = nil
        schCheck(cv)
        dbSave(cv)
        dbClose(cv)
        cv = nil
        foreach(m openedMasters
          dbClose(m)
        )
        openedMasters = nil
        t
      )
      t
    )
    when(port close(port))
    when(cv dbClose(cv))
    foreach(m openedMasters dbClose(m))
    if(res then
      printf("__NS_OK__ %s\n" token)
    else
      printf("__NS_ERR__ %s %s\n" token nsPdkCleanField(errset.errset))
    )
    drain(poport)
  )
)

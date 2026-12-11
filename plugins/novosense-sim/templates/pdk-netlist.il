; Stateless SKILL helper loaded once per OCEAN worker (after novosense_cdf_engine.il).
; Protocol: every job call emits one sentinel line:
;   __NS_OK__ <token>
;   __NS_ERR__ <token> <message>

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

procedure(nsPdkWriteReport(port instName cdfRes requestedKeys)
  let((seen keys afterTbl row key valStr chg)
    afterTbl = makeTable("nsAfter" nil)
    foreach(row cdfRes->after
      afterTbl[car(row)] = row
    )
    seen = makeTable("nsSeen" nil)
    keys = append(requestedKeys '("model" "w" "l" "fw" "fingers" "nf" "m" "simW" "simM" "as" "ad" "ps" "pd" "nrs" "nrd"))
    foreach(chg cdfRes->changed
      keys = append(keys list(car(chg)))
    )
    foreach(key keys
      unless(seen[key]
        seen[key] = t
        row = afterTbl[key]
        when(row
          fprintf(port "DEV\t%s\t%s\t%s\t%s\n" instName key cadr(row) caddr(row))
        )
      )
    )
    foreach(chg cdfRes->changed
      fprintf(port "CHG\t%s\t%s\t%s\t%s\n" instName car(chg) cadr(chg) caddr(chg))
    )
  )
)

procedure(nsPdkFormatValidParams(validParams)
  let((parts count vp)
    parts = nil
    count = 0
    foreach(vp validParams
      when(count < 25
        parts = cons(sprintf(nil "%s(%s)" car(vp) cadr(vp)) parts)
      )
      count = count + 1
    )
    if(count > 25 then
      sprintf(nil "%s, ... (%d total)" buildString(reverse(parts) ", ") count)
    else
      buildString(reverse(parts) ", ")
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
        unless(isCallable('nsCdfApplyOrdered)
          error("Shared CDF engine (novosense_cdf_engine.il) is not loaded")
        )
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
          let((instName masterLib masterCell masterView params pinNets master inst cdfRes reqKeys)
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
            reqKeys = foreach(mapcar pair params car(pair))
            cdfRes = nsCdfApplyOrdered(inst params)
            unless(cdfRes->ok
              if(cdfRes->status == "unknown_param" then
                error("[%s] %s Valid CDF parameters: [%s]"
                  cdfRes->status cdfRes->error nsPdkFormatValidParams(cdfRes->validParams))
              else
                error("[%s/%s/%s] %s: %s"
                  cdfRes->status cdfRes->stage cdfRes->param instName cdfRes->error)
              )
            )
            nsPdkWriteReport(port instName cdfRes reqKeys)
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
      printf("__NS_ERR__ %s %s\n" token nsCdfCleanText(errset.errset))
    )
    drain(poport)
  )
)

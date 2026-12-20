#!/usr/bin/env bash

locked_value() {
  local file=$1 key=$2 section=${3:-}
  # YAML reserves @ at the start of a scalar, so scoped npm keys are quoted.
  if [[ $section == plugins && $key == @*/* ]]; then key="\"$key\""; fi
  awk -v key="$key" -v section="$section" '
    /^[^[:space:]#]/ { active = ($0 == section ":") }
    {
      prefix = (section == "" ? "" : "  ") key ":"
      if ((section == "" || active) && index($0, prefix) == 1) {
        count++
        value = substr($0, length(prefix) + 1)
      }
    }
    END {
      valid = (key == "dshGenuiPatchDir" ? value ~ /^ +"patches\/[a-z0-9-]+"$/ : value ~ /^ +"[A-Za-z0-9.+_-]+"$/)
      if (count != 1 || !valid) {
        print "E_VERSION_LOCK: missing, duplicate or invalid " section "/" key " in " FILENAME > "/dev/stderr"
        exit 1
      }
      gsub(/[ "]/, "", value)
      print value
    }
  ' "$file"
}

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then
  locked_value "$@"
fi

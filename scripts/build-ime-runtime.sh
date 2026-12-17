#!/usr/bin/env bash
set -Eeuo pipefail
unset LD_LIBRARY_PATH LD_PRELOAD
umask 022
export LC_ALL=C

repo=$(cd -- "$(dirname -- "$(realpath -e -- "$0")")/.." && pwd -P)
output=
ibus_rime_version=1.6.0
source_root=/opt/rime-build
engine_source="$source_root/irm-$ibus_rime_version"
rime_source="$source_root/rime-ice"
local_prefix=/usr/local

die() { printf 'build-ime-runtime: %s\n' "$*" >&2; exit 1; }
log() { printf 'build-ime-runtime: %s\n' "$*" >&2; }

while (( $# )); do
  case "$1" in
    --output)
      [[ -n ${2:-} && $2 != --* ]] || die '--output requires a directory'
      output=$2
      shift 2
      ;;
    -h|--help)
      printf '%s\n' 'Usage: build-ime-runtime.sh --output DIR' \
        'Build the portable IBus and Rime runtime in DIR/runtime/ime using local build inputs.'
      exit 0
      ;;
    *) die "unknown argument: $1" ;;
  esac
done

[[ -n $output ]] || die '--output is required'
[[ $(uname -m) == x86_64 ]] || die 'the build inputs require x86_64'
[[ ! -L $(realpath -ms -- "$output") ]] || die "output is a symbolic link: $output"
output=$(realpath -m -- "$output")
[[ $output != / && $output != "$repo" && $repo != "$output/"* &&
   $output != "$repo/upstream" && $output != "$repo/upstream/"* &&
   $output != "$source_root" && $output != "$source_root/"* ]] ||
  die "unsafe output directory: $output"
runtime="$output/runtime"
destination="$runtime/ime"
[[ ! -L $runtime ]] || die "runtime is a symbolic link: $runtime"

managed_destination() {
  [[ ! -L $destination ]] || die "IME destination is a symbolic link: $destination"
  if [[ -e $destination ]]; then
    [[ -d $destination && -f $destination/IME_MARKER && ! -L $destination/IME_MARKER ]] &&
      grep -Fxq 'novosense-analog-agent-ime' "$destination/IME_MARKER" ||
      die "IME destination is not managed by this builder: $destination"
  fi
}

managed_destination
for command in cmake pkg-config gcc patch python3.11 readelf ldd glib-compile-schemas flock timeout; do
  command -v "$command" >/dev/null || die "required build tool missing: $command"
done
for input in "$engine_source/CMakeLists.txt" "$rime_source/default.yaml" \
  "$local_prefix/bin/rime_deployer" "$local_prefix/include/rime_api.h" \
  "$local_prefix/share/opencc/s2t.json"; do
  [[ -r $input ]] || die "required build input missing: $input"
done
export PKG_CONFIG_PATH="$local_prefix/lib64/pkgconfig"
ibus_version=$(pkg-config --modversion ibus-1.0)
rime_version=$(pkg-config --modversion rime)
dbus_version=$(/usr/bin/dbus-daemon --version | sed -n '1s/.* //p')
rime_ice_version=$(sed -nE "s/^config_version: '([0-9-]+)'.*/\1/p" "$rime_source/default.yaml")
for version in "$ibus_version" "$rime_version" "$dbus_version" "$rime_ice_version"; do
  [[ $version =~ ^[0-9][0-9.-]*$ ]] || die "unexpected build input version: $version"
done

mkdir -p -- "$runtime"
stage=$(mktemp -d -- "$runtime/.novosense-ime-build.XXXXXX")
work=
cleanup() {
  local status=$?
  trap - ERR
  if [[ -d $stage/previous && ! -e $destination && ! -L $destination ]]; then
    if ! mv -T -- "$stage/previous" "$destination"; then
      log "could not restore previous runtime at $stage/previous"
      return 1
    fi
  fi
  rm -rf -- "$stage" ${work:+"$work"} || status=1
  return "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'log "failed at line $LINENO (exit $?)"' ERR

work=$(mktemp -d /tmp/novosense-ime-build.XXXXXX)
ime="$stage/ime"
share="$ime/share"
rime_data="$share/rime-data"
schemas="$share/glib-2.0/schemas"
mkdir -p -- "$ime"/{bin,lib64,immodules} "$share"/{dbus,ibus/component,ibus-rime/icons} \
  "$schemas" "$rime_data"/{build,opencc} "$work"/{home,rime-user}

log "collecting IBus $ibus_version, D-Bus $dbus_version and Rime $rime_version"
install -m 755 -- /usr/bin/{ibus-daemon,ibus,dbus-daemon} /usr/libexec/ibus-ui-gtk3 "$ime/bin/"
install -m 644 -- /usr/lib64/gtk-3.0/3.0.0/immodules/im-ibus.so "$ime/immodules/im-ibus.so"
cp -a -- /usr/share/ibus/keymaps "$share/ibus/"
install -m 644 -- "$engine_source"/icons/*.png "$share/ibus-rime/icons/"
ln -s -- rime.png "$share/ibus-rime/icons/ibus-rime.png"
sed -e 's|@CMAKE_INSTALL_FULL_LIBEXECDIR@/ibus-rime/ibus-engine-rime|__ENGINE_EXEC__|' \
  -e 's|@CMAKE_INSTALL_FULL_DATADIR@/ibus-rime/icons/rime.png|__ICON_FILE__|' \
  "$engine_source/rime.xml.in" > "$share/ibus/component/rime.xml.template"

cat > "$share/dbus/session.conf.template" <<'DBUS'
<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN"
 "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig>
  <type>session</type>
  <listen>__LISTEN_ADDRESS__</listen>
  <auth>EXTERNAL</auth>
  <policy context="default">
    <allow send_destination="*" eavesdrop="true"/>
    <allow eavesdrop="true"/>
    <allow own="*"/>
  </policy>
</busconfig>
DBUS

# Only the IBus client and the Rime dependency chain belong in the private libdir.
library_sources=(
  /usr/lib64/libibus-1.0.so.5
  "$local_prefix"/lib64/{librime.so.1,libboost_regex.so.1.75.0,libglog.so.1,libmarisa.so.0,libopencc.so.1.4}
  /usr/lib64/{libyaml-cpp.so.0.6,libleveldb.so.1,libsnappy.so.1,liblua-5.3.so}
)
declare -A allowed_libraries=()
for source in "${library_sources[@]}"; do
  real=$(realpath -e -- "$source") || die "private library missing: $source"
  name=${source##*/}
  file=${real##*/}
  dynamic=$(readelf -dW -- "$real")
  [[ $dynamic == *"(SONAME)"*"[$name]"* ]] || die "unexpected SONAME: $source"
  install -m 644 -- "$real" "$ime/lib64/$file"
  if [[ $name != "$file" ]]; then
    ln -s -- "$file" "$ime/lib64/$name"
  fi
  allowed_libraries["$name"]=1
  allowed_libraries["$file"]=1
done

# Copy and patch the engine in an isolated directory, then link its RUNPATH.
log "compiling ibus-rime $ibus_rime_version"
cp -a -- "$engine_source" "$work/engine"
patch --batch --forward --fuzz=0 -d "$work/engine" -p1 < "$repo/patches/ibus-rime-portable-env.patch"
timeout --kill-after=10s 2m cmake -S "$work/engine" -B "$work/engine-build" \
  -DCMAKE_BUILD_TYPE=Release -DCMAKE_INSTALL_PREFIX=/usr \
  -DRime_DIR="$local_prefix/share/cmake/rime" \
  -DRIME_DATA_DIR="$local_prefix/share/rime-data" \
  -DCMAKE_BUILD_WITH_INSTALL_RPATH=ON '-DCMAKE_INSTALL_RPATH=$ORIGIN/../lib64'
timeout --kill-after=10s 2m cmake --build "$work/engine-build" --parallel 2
install -m 755 -- "$work/engine-build/ibus-engine-rime" "$ime/bin/ibus-engine-rime"

# Rocky's copied ELF objects have no spare space in .dynstr for a new RUNPATH.
# Shorten existing paths in place. For objects with no path, move the string
# table to the end of the last LOAD, past its zero-filled BSS, and consume one
# of the spare DT_NULL slots. Keep section offsets in sync for readelf.
python3.11 - "$ime" <<'ELF'
from pathlib import Path
import struct
import sys

PROGRAM = struct.Struct("<II6Q")
SECTION = struct.Struct("<II4QII2Q")
DYNAMIC = struct.Struct("<qQ")
PT_LOAD, PT_DYNAMIC = 1, 2
DT_NULL, DT_STRTAB, DT_STRSZ, DT_RPATH, DT_RUNPATH = 0, 5, 10, 15, 29
SHT_NOBITS, SHF_ALLOC = 8, 2


def set_runpath(path, value, required=False):
    data = bytearray(path.read_bytes())
    if data[:7] != b"\x7fELF\x02\x01\x01" or struct.unpack_from("<H", data, 18)[0] != 62:
        raise ValueError("expected a little-endian x86_64 ELF")
    phoff, shoff = struct.unpack_from("<QQ", data, 32)
    phsize, phcount, shsize, shcount = struct.unpack_from("<4H", data, 54)
    if phsize != PROGRAM.size or shsize != SECTION.size or not phcount or not shcount:
        raise ValueError("unsupported ELF header sizes")
    program_offsets = range(phoff, phoff + phcount * phsize, phsize)
    programs = {pos: PROGRAM.unpack_from(data, pos) for pos in program_offsets}
    dynamic = next(p for p in programs.values() if p[0] == PT_DYNAMIC)
    entries = {}
    for pos in range(dynamic[2], dynamic[2] + dynamic[5], DYNAMIC.size):
        tag, arg = DYNAMIC.unpack_from(data, pos)
        entries[tag] = (pos, arg)
        if tag == DT_NULL:
            break

    strtab = entries[DT_STRTAB][1]
    strsize = entries[DT_STRSZ][1]
    loads = {pos: p for pos, p in programs.items() if p[0] == PT_LOAD}
    containing = next(p for p in loads.values() if
                      p[3] <= strtab and strtab + strsize <= p[3] + p[5])
    stroff = containing[2] + strtab - containing[3]
    value = value.encode() + b"\0"

    old_paths = [entries[tag][1] for tag in (DT_RPATH, DT_RUNPATH) if tag in entries]
    if old_paths:
        for old in set(old_paths):
            start = stroff + old
            end = data.index(0, start, stroff + strsize) + 1
            if len(value) > end - start:
                raise ValueError("existing RUNPATH is too short")
            data[start:end] = value.ljust(end - start, b"\0")
    elif required:
        null = entries[DT_NULL][0]
        if null + 2 * DYNAMIC.size > dynamic[2] + dynamic[5] or \
                DYNAMIC.unpack_from(data, null + DYNAMIC.size) != (DT_NULL, 0):
            raise ValueError("no spare DT_NULL slot")

        last_pos, last = max(loads.items(), key=lambda item: item[1][3])
        cut = last[2] + last[5]
        bss_size = last[6] - last[5]
        if bss_size < 0 or phoff + phcount * phsize > cut or shoff < cut or \
                any(p[5] and p[2] + p[5] > cut for p in programs.values()):
            raise ValueError("unsupported LOAD layout")

        section_offsets = range(shoff, shoff + shcount * shsize, shsize)
        sections = {pos: list(SECTION.unpack_from(data, pos)) for pos in section_offsets}
        dynstr = next(s for s in sections.values() if s[3:6] == [strtab, stroff, strsize])
        new_table = data[stroff:stroff + strsize] + value
        padding = max(8, *(s[8] for s in sections.values()))
        if padding & (padding - 1):
            raise ValueError("invalid ELF section alignment")
        extra = b"\0" * bss_size + new_table
        inserted_size = (len(extra) + padding - 1) & -padding

        for pos, section in sections.items():
            if section is dynstr:
                section[3:6] = [last[3] + last[6], cut + bss_size, len(new_table)]
            elif section[5] and section[1] != SHT_NOBITS and section[4] + section[5] > cut:
                if section[2] & SHF_ALLOC or section[4] < cut:
                    raise ValueError("file-backed section crosses the last LOAD boundary")
                section[4] += inserted_size
            SECTION.pack_into(data, pos, *section)

        struct.pack_into("<Q", data, 40, shoff + inserted_size)
        new_size = last[6] + len(new_table)
        PROGRAM.pack_into(data, last_pos, *last[:5], new_size, new_size, last[7])
        DYNAMIC.pack_into(data, entries[DT_STRTAB][0], DT_STRTAB, dynstr[3])
        DYNAMIC.pack_into(data, entries[DT_STRSZ][0], DT_STRSZ, len(new_table))
        DYNAMIC.pack_into(data, null, DT_RUNPATH, strsize)
        data[cut:cut] = extra.ljust(inserted_size, b"\0")
    else:
        return
    path.write_bytes(data)


ime = Path(sys.argv[1])
for path in sorted((ime / "lib64").iterdir()):
    if not path.is_symlink():
        try:
            set_runpath(path, "$ORIGIN", path.name.startswith("libleveldb.so."))
        except (ValueError, KeyError, StopIteration, struct.error) as error:
            sys.exit(f"{path}: cannot set RUNPATH: {error}")

for path in [*(ime / "bin").glob("ibus*"), ime / "immodules/im-ibus.so"]:
    if path.name != "ibus-engine-rime":
        try:
            set_runpath(path, "$ORIGIN/../lib64", required=True)
        except (ValueError, KeyError, StopIteration, struct.error) as error:
            sys.exit(f"{path}: cannot set RUNPATH: {error}")
ELF

schema_source=/usr/share/glib-2.0/schemas/org.freedesktop.ibus.gschema.xml
mkdir -- "$work/schemas"
install -m 644 -- "$schema_source" "$work/schemas/"
cat > "$work/schemas/90-portable-ibus.gschema.override" <<'GSETTINGS'
[org.freedesktop.ibus.general]
preload-engines=['rime']
engines-order=['rime']
use-system-keyboard-layout=true
use-xmodmap=false

[org.freedesktop.ibus.general.hotkey]
trigger=[]
triggers=[]
next-engine=[]
next-engine-in-menu=[]

[org.freedesktop.ibus.panel]
show-icon-on-systray=false

[org.freedesktop.ibus.panel.emoji]
hotkey=[]
unicode-hotkey=[]
load-emoji-at-startup=false
load-unicode-at-startup=false
GSETTINGS
glib-compile-schemas --strict --targetdir="$schemas" "$work/schemas"

log 'building clean Rime Ice dictionaries'
cp -- "$rime_source"/*.yaml "$rime_source"/{custom_phrase.txt,LICENSE} "$rime_data/"
cp -a -- "$rime_source"/{cn_dicts,en_dicts,lua} "$rime_data/"
cp -- "$local_prefix"/share/opencc/* "$rime_source"/opencc/* "$rime_data/opencc/"
install -m 644 -- "$engine_source/ibus_rime.yaml" "$rime_data/ibus_rime.yaml"

python3.11 - "$rime_data/default.yaml" <<'RIME_CONFIG'
from pathlib import Path
import re
import sys

path = Path(sys.argv[1])
settings = path.read_text(encoding="utf-8")
settings, shifts_l = re.subn(r"(?m)^    Shift_L: [^\s#]+", "    Shift_L: commit_code", settings)
settings, shifts_r = re.subn(r"(?m)^    Shift_R: [^\s#]+", "    Shift_R: commit_code", settings)
settings, binders = re.subn(
    r"(?m)^key_binder:\n(?:  [^\n]*\n|\n)*?^  bindings:\n",
    lambda match: match[0] + "    - { when: always, accept: Control+Alt+space, toggle: ascii_mode }\n",
    settings,
)
if shifts_l != 1 or shifts_r != 1 or binders != 1:
    sys.exit("could not configure the Rime Ice keyboard shortcuts")
path.write_text(settings, encoding="utf-8")
RIME_CONFIG

python3.11 - "$rime_data/rime_ice.schema.yaml" <<'RIME_EMOJI'
from pathlib import Path
import re
import sys

path = Path(sys.argv[1])
schema = path.read_text(encoding="utf-8")
schema, count = re.subn(
    r"(?m)(^  - name: emoji\n(?:    [^\n]*\n)*?    reset: )1\b",
    r"\g<1>0",
    schema,
)
if count != 1:
    sys.exit(f"could not disable default emoji switch in {path} (count={count})")
path.write_text(schema, encoding="utf-8")
RIME_EMOJI

if ! env -i PATH=/usr/bin:/bin HOME="$work/home" LC_ALL=C GLOG_logtostderr=1 \
  LD_LIBRARY_PATH="$ime/lib64" timeout --kill-after=10s 5m \
  "$local_prefix/bin/rime_deployer" --build "$work/rime-user" "$rime_data" "$rime_data/build" \
  > "$work/rime-build.log" 2>&1; then
  tail -n 60 -- "$work/rime-build.log" >&2
  die 'Rime dictionary build failed'
fi
# This frontend config is standalone YAML. Seed a prebuilt copy for first startup.
install -m 644 -- "$rime_data/ibus_rime.yaml" "$rime_data/build/ibus_rime.yaml"
for data in default.yaml rime_ice.schema.yaml rime_ice.table.bin rime_ice.prism.bin; do
  [[ -s $rime_data/build/$data ]] || die "prebuilt Rime data missing: $data"
done
grep -Eq '^[[:space:]]+Shift_L: commit_code$' "$rime_data/build/default.yaml" ||
  die 'prebuilt Rime data lacks the Shift_L shortcut'
grep -Eq '^[[:space:]]+Shift_R: commit_code$' "$rime_data/build/default.yaml" ||
  die 'prebuilt Rime data lacks the Shift_R shortcut'
for config in default.yaml rime_ice.schema.yaml; do
  grep -Eq 'accept: "?Control\+Alt\+space"?, toggle: ascii_mode[,}]' "$rime_data/build/$config" ||
    die "prebuilt Rime config lacks the Control+Alt+space shortcut: $config"
done
forbidden=$(find "$rime_data" \( -name '*.userdb*' -o -name installation.yaml -o -name user.yaml \
  -o -name sync -o -name '*.custom.yaml' -o -name .git -o \( ! -type d ! -type f \) \) -print -quit)
[[ -z $forbidden ]] || die "unexpected file in Rime data: $forbidden"

log 'checking ELF paths and dependency resolution with an empty environment'
for lib in "$ime"/lib64/*; do
  name=${lib##*/}
  [[ ${allowed_libraries[$name]:-} == 1 ]] || die "library outside the private allowlist: $name"
  if [[ -L $lib ]]; then
    link=$(readlink -- "$lib")
    [[ $link != */* && -f $ime/lib64/$link && ! -L $ime/lib64/$link ]] ||
      die "invalid relative library link: $lib -> $link"
  fi
done

for elf in "$ime"/bin/* "$ime/immodules/im-ibus.so" "$ime"/lib64/*.so*; do
  [[ ! -L $elf ]] || continue
  dynamic=$(readelf -dW -- "$elf")
  runpath=$(sed -nE 's/.*\((RPATH|RUNPATH)\).*\[(.*)\].*/\2/p' <<< "$dynamic")
  case "$elf" in
    "$ime"/bin/ibus*|"$ime/immodules/im-ibus.so")
      [[ $runpath == '$ORIGIN/../lib64' ]] || die "missing private RUNPATH: $elf"
      ;;
    *)
      [[ -z $runpath || $runpath == '$ORIGIN' ]] || die "unexpected RUNPATH on $elf: $runpath"
      ;;
  esac
  dependencies=$(env -i PATH=/usr/bin:/bin LD_LIBRARY_PATH= LC_ALL=C ldd -r "$elf" 2>&1) ||
    die "ldd failed on $elf: $dependencies"
  [[ $dependencies != *'not found'* && $dependencies != *'undefined symbol'* ]] ||
    die "unresolved dependency on $elf: $dependencies"
  found_ibus=false
  while IFS= read -r line; do
    if [[ $line =~ ^[[:space:]]*([^[:space:]]+)[[:space:]]+=\>[[:space:]]+(.*)[[:space:]]+\(0x[0-9a-f]+\)$ ]]; then
      name=${BASH_REMATCH[1]}
      location=${BASH_REMATCH[2]}
      if [[ ${allowed_libraries[$name]:-} == 1 ]]; then
        [[ $(realpath -e -- "$location") == "$(realpath -e -- "$ime/lib64/$name")" ]] ||
          die "private dependency fell back to the host on $elf: $line"
        if [[ $name == libibus-1.0.so.5 ]]; then found_ibus=true; fi
      else
        [[ $location == /lib64/* || $location == /usr/lib64/* ]] ||
          die "dependency is outside the system or private library directories on $elf: $line"
      fi
    elif [[ $line == *' => '* ]]; then
      die "unexpected ldd output on $elf: $line"
    fi
  done <<< "$dependencies"
  case "$elf" in
    "$ime"/bin/ibus*|"$ime/immodules/im-ibus.so")
      [[ $found_ibus == true ]] ||
        die "private libibus was not resolved on $elf"
      ;;
  esac
done

{
  printf 'novosense-analog-agent-ime\nbuilder=build-ime-runtime.sh\n'
  printf 'ibus=%s\nibus_rime=%s\nlibrime=%s\nrime_ice=%s\ndbus=%s\n' \
    "$ibus_version" "$ibus_rime_version" "$rime_version" "$rime_ice_version" "$dbus_version"
} > "$ime/IME_MARKER"

exec {publish_lock}<"$runtime"
flock -x -w 30 "$publish_lock" || die "timed out waiting to publish $destination"
managed_destination
if [[ -d $destination ]]; then
  mv -T -- "$destination" "$stage/previous"
fi
mv -T -- "$ime" "$destination"
log "runtime ready at $destination"

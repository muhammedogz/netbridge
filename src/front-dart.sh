#!/bin/bash -p
# Stands in front of `dart` in the PATH for commands that run Dart apps by
# themselves: melos, dart_frog, make. If this is about to run an app, it adds
# the options by which netbridge gets into it, see dart.ts. Anything else goes
# to the real program as it is.
nb_by=$_
nb_front=${0%/*}
nb_args=("$@")
nb_find=$PATH
PATH=
nb_rest=$nb_find:
while [[ $nb_rest ]]; do
  nb_folder=${nb_rest%%:*}
  nb_rest=${nb_rest#*:}
  [[ $nb_folder/dart -ef $0 ]] || PATH+=:$nb_folder
done
PATH=${PATH#:}
nb_real=$(type -P dart)

# Without a netbridge that has it go on, the app would wait forever.
nb_is_there() { [[ -d $NETBRIDGE_DART ]] && (exec 3<>"/dev/tcp/127.0.0.1/$NETBRIDGE_PORT") 2>/dev/null; }

nb_kind=
nb_own=1
nb_keep=
for nb_word in "$@"; do
  case $nb_word in
    --write-service-info*) nb_kind=; break ;;
    --enable-vm-service* | --observe*) nb_own= ;;
    --pause-isolates-on-start) nb_keep=-keep ;;
    -*) ;;
    run) if [[ $nb_kind == run ]]; then break; else nb_kind=run; fi ;;
    *) if [[ $nb_kind != run && $nb_word == *.dart ]]; then nb_kind=file; fi; break ;;
  esac
done

if [[ $nb_kind ]] && nb_is_there; then
  nb_options=()
  if [[ $nb_own ]]; then nb_options+=(-DSILENT_VM_SERVICE=true --enable-vm-service=0 --no-dds); fi
  if [[ ! $nb_keep ]]; then nb_options+=(--pause-isolates-on-start); fi
  nb_args=("${nb_options[@]}" "--write-service-info=$NETBRIDGE_DART/vm-$$$nb_keep.json" "$@")
else
  # What it starts may run an app.
  PATH=$nb_find
fi
if [[ $nb_by -ef $0 ]]; then nb_by=$nb_real; fi
unset nb_front nb_find
if [[ ! $nb_real ]]; then
  echo "dart: command not found" >&2
  exit 127
fi
# "${a[@]+…}": bash 3 of macOS takes an empty list for one that isn't set.
_=$nb_by exec "$nb_real" ${nb_args[@]+"${nb_args[@]}"}

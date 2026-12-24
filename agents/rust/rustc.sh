#!/bin/sh
# Cargo calls this in place of rustc, as RUSTC_WRAPPER says: `rustc.sh rustc …`.
# For the few crates that make or take HTTP requests it has rustc compile a
# copy with netbridge in it. See src/rust.ts.
#
# Everything that takes longer than starting rustc would be paid for by each
# crate of a build, so this is a shell file. Node only runs for those few.
nb_rustc=$1
nb_id=${0##*-}
nb_id=${nb_id%.sh}

nb_run() { # with the wrapper of the user, such as sccache
  if [ "$NETBRIDGE_RUSTC_WRAPPER" ]; then "$NETBRIDGE_RUSTC_WRAPPER" "$@"; else "$@"; fi
}
nb_exec() {
  if [ "$NETBRIDGE_RUSTC_WRAPPER" ]; then exec "$NETBRIDGE_RUSTC_WRAPPER" "$@"; else exec "$@"; fi
}

nb_name= nb_before=
for nb_arg in "$@"; do
  case $nb_before in --crate-name) nb_name=$nb_arg ;; esac
  nb_before=$nb_arg
done

# Cargo on stable makes the names of the files it builds from this text. That
# keeps ours apart from those of a script that has a wrapper of its own instead.
# For the rest see rustEnv() in src/rust.ts.
if [ $# = 2 ] && [ "$2" = -vV ]; then
  nb_run "$@" || exit
  echo "netbridge: $nb_id"
  exit
fi

case $nb_name in
  actix_http | hyper | hyper_util | tokio | reqwest | tonic | ureq) ;;
  *) nb_exec "$@" ;;
esac
[ "$NETBRIDGE_NODE" ] || nb_exec "$@"

# Prints the source file to compile in place of which one.
nb_plan=$(NODE_OPTIONS= NETBRIDGE_CARGO_PID=$PPID "$NETBRIDGE_NODE" "${0%/*/*/*}/rustc.js" "$@") || nb_exec "$@"
[ "$nb_plan" ] || nb_exec "$@"
{
  IFS= read -r nb_from
  IFS= read -r nb_to
  IFS= read -r nb_remap
  IFS= read -r nb_said
} <<END
$nb_plan
END

# Cargo reads what rustc says. If our copy can't be compiled, it is to know nothing of that.
nb_patched() {
  shift
  for nb_arg; do
    shift
    if [ "$nb_arg" = "$nb_from" ]; then nb_arg=$nb_to; fi
    set -- "$@" "$nb_arg"
  done
  nb_run "$nb_rustc" "$@" "$nb_remap" ${NETBRIDGE_RUST_FAULTS:+--cfg netbridge_faults} 2>"$nb_said"
}
nb_patched "$@"
nb_code=$?
if [ $nb_code = 0 ] || [ $nb_code -gt 128 ]; then
  cat "$nb_said" >&2
  exit $nb_code
fi
if [ "$NETBRIDGE_DEBUG" ]; then
  echo "[netbridge] can't build $nb_name with netbridge in it, see $nb_said" >&2
fi
nb_exec "$@"

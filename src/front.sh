#!/bin/sh
# Stands in front of `node` or `bun` in the PATH, by that name, where one of the
# two variables that load netbridge gets lost: NODE_OPTIONS in a script that
# gives it a value of its own, as in `NODE_OPTIONS=--inspect next dev`, and
# BUN_INSPECT_PRELOAD under Turborepo, which doesn't know it. This fills in the
# one from the other, takes itself out of the PATH and starts the real program.
nb_by=$_ # where a shell tells a program its own path
nb_folder=${0%/*}
nb_path=:$PATH:
case $nb_path in
  *":$nb_folder:"*)
    PATH=${nb_path%%":$nb_folder:"*}:${nb_path#*":$nb_folder:"}
    PATH=${PATH#:}
    PATH=${PATH%:}
    ;;
esac
# The preload is in our own folder. In NODE_OPTIONS its path is in quotes.
nb_home=${nb_folder%/bin/*}/
nb_quoted="\"$nb_home"
case $BUN_INSPECT_PRELOAD:$NODE_OPTIONS in
  :*"$nb_quoted"*)
    nb_rest=${NODE_OPTIONS##*"$nb_quoted"}
    nb_rest=${nb_rest%%\"*}
    export BUN_INSPECT_PRELOAD="$nb_home$nb_rest"
    ;;
  "$nb_home"*:*"$BUN_INSPECT_PRELOAD"*) ;;
  # A value with nothing in it is left alone: that is how Electron apps want it.
  "$nb_home"*:*[!\ ]*) NODE_OPTIONS="$NODE_OPTIONS --require \"$BUN_INSPECT_PRELOAD\"" ;;
esac
# `bun run` tells what it starts where it has found Node.
if [ "$NODE" = "$0" ]; then NODE=$(command -v node); fi
if [ "$npm_node_execpath" = "$0" ]; then npm_node_execpath=$(command -v node); fi
if [ "$nb_by" = "$0" ]; then nb_by=$(command -v "${0##*/}"); fi
_=$nb_by exec "${0##*/}" "$@"

#!/bin/bash -p
# Stands in front of `node` or `bun` in the PATH, by that name, where one of the
# two variables that load netbridge gets lost: NODE_OPTIONS in a script that
# gives it a value of its own, as in `NODE_OPTIONS=--inspect next dev`, and
# BUN_INSPECT_PRELOAD under Turborepo, which doesn't know it. This fills in the
# one from the other, takes itself out of the PATH and starts the real program.
#
# In bash, as other shells drop variables with a name like `my-port`. With -p it
# reads no file and no options of the user's.
nb_by=$_ # where a shell tells a program its own path
nb_name=${0##*/}
nb_rest=$PATH:
PATH=
while [[ $nb_rest ]]; do
  nb_folder=${nb_rest%%:*}
  nb_rest=${nb_rest#*:}
  [[ $nb_folder/$nb_name -ef $0 ]] || PATH+=:$nb_folder
done
PATH=${PATH#:}

# The preload is in our own folder. In NODE_OPTIONS its path is in quotes.
nb_home=${0%/bin/*}/
nb_quoted="\"$nb_home"
if [[ ! $BUN_INSPECT_PRELOAD && $NODE_OPTIONS == *"$nb_quoted"* ]]; then
  nb_rest=${NODE_OPTIONS##*"$nb_quoted"}
  export BUN_INSPECT_PRELOAD=$nb_home${nb_rest%%\"*}
elif [[ $BUN_INSPECT_PRELOAD == "$nb_home"* && $NODE_OPTIONS != *"$BUN_INSPECT_PRELOAD"* && $NODE_OPTIONS == *[!\ ]* ]]; then
  # A value with nothing in it is left alone: that is how Electron apps want it.
  NODE_OPTIONS+=" --require \"$BUN_INSPECT_PRELOAD\""
fi

# `bun run` tells what it starts where it has found Node.
if [[ $NODE -ef $0 ]]; then NODE=$(type -P node); fi
if [[ $npm_node_execpath -ef $0 ]]; then npm_node_execpath=$(type -P node); fi
if [[ $nb_by -ef $0 ]]; then nb_by=$(type -P "$nb_name"); fi
_=$nb_by exec "$nb_name" "$@"

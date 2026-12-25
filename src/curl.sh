#!/bin/sh
# Bash takes the options of the script that has started it, if that exports SHELLOPTS.
{ set +xuv; } 2>/dev/null
# Stands in front of `curl` in the PATH, for the scripts that netbridge runs. It
# takes itself out of the PATH and starts the real one with our library in it,
# see curl.ts. If that isn't the one the library was tried with, or the library
# is gone, it starts it as it is.
#
# It looks at no folder behind the one that has it: on WSL there are dozens from
# Windows, and each takes milliseconds.
nb_rest=$PATH:
nb_curl=
PATH=
while [ "$nb_rest" ] && [ ! "$nb_curl" ]; do
  nb_folder=${nb_rest%%:*}
  nb_rest=${nb_rest#*:}
  [ "$nb_folder/curl" -ef "$0" ] && continue
  PATH=$PATH:$nb_folder
  [ -f "$nb_folder/curl" ] && [ -x "$nb_folder/curl" ] && nb_curl=$nb_folder/curl
done
[ "$nb_rest" ] && PATH=$PATH:${nb_rest%:}
PATH=${PATH#:}
if [ "$NETBRIDGE_PORT" ] && [ -r "$NETBRIDGE_CURL_LIBRARY" ] && [ "$nb_curl" -ef "$NETBRIDGE_CURL" ]; then
  # Behind those that are in there already: some have to be the first.
  LD_PRELOAD=${LD_PRELOAD:+$LD_PRELOAD:}$NETBRIDGE_CURL_LIBRARY
  export LD_PRELOAD
fi
exec curl "$@"

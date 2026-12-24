#!/bin/sh
# Calls by curl in many ways. What it prints has to be the same with netbridge.
API=$ORIGIN
show() { echo "= $1"; shift; "$@"; echo " ($?)"; }

post() {
  curl -sS -X POST \
    -H 'content-type: application/json' \
    -d '{"a":1}' "$API/echo?case=post"
}

show get curl -s "$ORIGIN/json?case=get"
show post post
show headers curl -si -H 'x-own: 1' "$API/terse?case=headers" | grep -v '^Date'
show head curl -sI "$API/json?case=head" | grep -v '^Date'
show gzip curl -s --compressed "$API/gzip?case=gzip"
show packed curl -s "$API/gzip?case=packed" | wc -c
show moved curl -sL -w '%{num_redirects} %{http_code}' "$API/moved?case=moved"
show missing curl -sf "$API/nowhere?case=missing"
show private curl -s --anyauth -u me:secret "$API/private?case=private"
show stdin sh -c 'echo "from stdin" | curl -s -T - "$ORIGIN/echo?case=stdin"'
show form curl -s -F 'a=b' -o /dev/null -w '%{http_code}' "$API/echo?case=form"
show two curl -s "$API/json?case=two&n=1" --next -s -d x=1 "$API/echo?case=two&n=2"
show together curl -sZ "$API/json?case=together&n=1" "$API/json?case=together&n=2"
show part sh -c 'curl -s "$ORIGIN/big?kb=2000&case=part" | head -c 5'
show slow curl -sS -m 1 "$API/slow?times=100&case=slow" -o /dev/null
show refused curl -sS "http://127.0.0.1:9/?case=refused"
show boom curl -sS "$API/boom?case=boom"
show verbose curl -sv "$API/json?case=verbose" 2>&1 | grep '^[<>{}]' | grep -v 'Date'
show trace curl -s --trace-ascii - "$API/json?case=trace" | grep -c '^[0-9a-f]\{4\}: '
show wrong curl --no-such-option
show version curl --version | head -n 1
show no-url curl
show other-place curl -s "file://$0" | head -n 1
export LC_ALL=xx_XX.UTF-8
show locale curl -s "$API/json?case=locale"
echo "[$LD_PRELOAD]"
exit 4

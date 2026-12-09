#!/bin/bash
# run.sh <id> <seconds> <command>   one command of the agent's.
# Started with `setsid -w`, so this script leads a session of its own and everything the command starts can be
# stopped together (pkill -s <pid>), by its time limit or by the owner pressing Stop. Killing the `docker exec`
# that started it would stop nothing in here.
id="$1"; seconds="$2"; command="$3"
mkdir -p /tmp/.al /work/.run 2>/dev/null
echo $$ > "/tmp/.al/$id.pid"
# a mark in the workspace itself: what the command writes there is newer than this (fs.mjs, "changed")
: > "/work/.run/.mark.$id" 2>/dev/null
trap 'rm -f "/tmp/.al/$id.pid"' EXIT
timeout --kill-after=3 "$seconds" bash -c "$command"

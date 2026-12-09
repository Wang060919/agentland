#!/bin/bash
# The first and only thing that runs as root in the agent's computer. It closes the network to everything
# private, gives the user the computer runs as a name, and then waits; every command comes in later through
# `docker exec` as that unprivileged user, who has no capability to undo any of this.
#
#   init.sh filtered   the internet, and nothing private: not this machine (host.docker.internal, the bridge's
#                      gateway), not the local network, not link-local addresses (cloud metadata), no IPv6
#   init.sh open       whatever the container's network reaches. The operator's choice (AGENT_COMPUTER_NETWORK=open)
set -eu
mode="${1:-filtered}"

if [ -n "${AL_UID:-}" ] && ! getent passwd "$AL_UID" >/dev/null 2>&1; then
  echo "agent:x:${AL_UID}:${AL_GID:-$AL_UID}:Agent:/home/agent:/bin/bash" >> /etc/passwd
fi

if [ "$mode" = "filtered" ]; then
  ipt() { iptables -w "$@"; }
  ipt -F OUTPUT
  ipt -A OUTPUT -o lo -j ACCEPT
  # answers to what came in from outside (the preview port published to this machine)
  ipt -A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
  # the resolver Docker gave us is a private address: names may be asked of it, and nothing else
  for ns in $(awk '$1 == "nameserver" && $2 !~ /:/ { print $2 }' /etc/resolv.conf); do
    ipt -A OUTPUT -d "$ns" -p udp --dport 53 -j ACCEPT
    ipt -A OUTPUT -d "$ns" -p tcp --dport 53 -j ACCEPT
  done
  for net in 0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12 192.0.0.0/24 192.168.0.0/16 198.18.0.0/15 224.0.0.0/4 240.0.0.0/4; do
    ipt -A OUTPUT -d "$net" -j REJECT --reject-with icmp-port-unreachable
  done
  # IPv6: none at all is easier to be sure of than a list of its private ranges
  if ip6tables -w -L OUTPUT >/dev/null 2>&1; then
    ip6tables -w -F OUTPUT
    ip6tables -w -A OUTPUT -o lo -j ACCEPT
    ip6tables -w -A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
    ip6tables -w -A OUTPUT -j REJECT
  fi
  # if the rules are not there, stop here: a computer that only looks filtered is worse than none
  ipt -C OUTPUT -d 169.254.0.0/16 -j REJECT --reject-with icmp-port-unreachable
  echo "agentland: network filtered"
elif [ "$mode" = "open" ]; then
  echo "agentland: network open"
else
  echo "agentland: unknown network mode: $mode" >&2
  exit 64
fi
# The agent service stops a computer nobody has used for a while. If the service itself is gone (it crashed, or was
# killed), nobody would: so the computer watches for that. No new process for AL_IDLE_SECONDS means nobody has run
# anything in here for that long, and it stops itself. (Each round of this loop starts one process, the sleep.)
idle="${AL_IDLE_SECONDS:-0}"
if [ "$idle" -gt 0 ] 2>/dev/null; then
  (
    read -r _ _ _ _ last < /proc/loadavg; since=$SECONDS
    while sleep 60; do
      read -r _ _ _ _ now < /proc/loadavg
      if [ $(( now - last )) -gt 1 ] || [ "$now" -lt "$last" ]; then since=$SECONDS; fi
      last=$now
      if [ $(( SECONDS - since )) -ge "$idle" ]; then echo "agentland: nobody has used this computer for ${idle}s, stopping"; kill -TERM 1; fi
    done
  ) &
fi
exec sleep infinity

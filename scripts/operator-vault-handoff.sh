#!/usr/bin/env bash
# Hand bittorrented's in-memory key vault unlocks from the old container to the new
# one on a deploy, so a redeploy does not lock every member's vault
# (src/lib/vault/handoff.ts). dev2's deploy-app.sh calls this by name.
#
#   operator-vault-handoff.sh export <container>   prints the handoff JSON on stdout (keep it in a variable, never a file)
#   operator-vault-handoff.sh import <container>   reads that JSON on stdin, prints {"ok":..,"imported":..}
#
# Keys only ever cross stdin/stdout pipes (never argv, so not in ps). An old image
# without the socket, or nobody unlocked: export prints nothing and exits non-zero,
# which deploy-app.sh treats as "nothing to hand off".
set -euo pipefail
op=${1:?usage: operator-vault-handoff.sh export|import <container>}
cid=${2:?container id or name}

# Runs inside the container: send stdin as one line to the socket, print the reply.
client='const net=require("net"),os=require("os"),path=require("path");
const sock=process.env.HANDOFF_SOCK||path.join(os.homedir(),".bittorrented-vault","handoff.sock");
let i="";process.stdin.setEncoding("utf8");
process.stdin.on("data",d=>i+=d).on("end",()=>{const c=net.connect(sock,()=>c.write(i.trim()+"\n"));
let o="";c.setEncoding("utf8");c.on("data",d=>o+=d);c.on("end",()=>process.stdout.write(o));
c.on("error",e=>{process.stderr.write("handoff socket: "+e.message+"\n");process.exit(1)})});'
run() { docker exec -i ${VAULT_HANDOFF_SOCKET:+-e HANDOFF_SOCK="$VAULT_HANDOFF_SOCKET"} "$cid" node -e "$client"; }

case "$op" in
  export)
    out=$(printf '{"op":"export"}' | run)
    case "$out" in *'"ok":true'*) printf '%s' "$out" ;; *) echo "${out:-no reply}" >&2; exit 1 ;; esac
    ;;
  import)
    in=$(cat)
    [ -n "$in" ] || { echo "nothing to import" >&2; exit 1; }
    req=$(printf '%s' "$in" | sed 's/^{"ok":true,/{"op":"import",/')
    # The new process may still be starting its socket: retry for ~30s.
    for _ in $(seq 1 15); do
      if out=$(printf '%s' "$req" | run 2>/dev/null) && [ -n "$out" ]; then
        printf '%s\n' "$out"
        case "$out" in *'"ok":true'*) exit 0 ;; *) exit 1 ;; esac
      fi
      sleep 2
    done
    echo "handoff socket never answered in $cid" >&2; exit 1
    ;;
  *) echo "unknown op: $op" >&2; exit 2 ;;
esac

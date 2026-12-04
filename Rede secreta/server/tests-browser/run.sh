#!/bin/bash
# uso: ./run.sh script.py  — arranca o servidor descartável, corre o teste, termina o servidor
cd /home/claude/e2e
rm -f server.log
node server.mjs > server.log 2>&1 &
SP=$!
for i in $(seq 1 60); do grep -q READY server.log && break; sleep 1; done
grep -q READY server.log || { echo "servidor não arrancou"; tail -20 server.log; kill $SP; exit 1; }
timeout 240 python3 "$@"
RC=$?
kill $SP 2>/dev/null
exit $RC

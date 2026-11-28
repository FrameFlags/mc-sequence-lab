#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
: "${JAVA_HOME:?set JAVA_HOME to a Java 21 JDK}"
exec "$JAVA_HOME/bin/java" -Xmx2G -jar server.jar nogui

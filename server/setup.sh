#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
: "${JAVA_HOME:?set JAVA_HOME to a Java 21 JDK}"
MC_VERSION="1.21.11"
RCON_PASSWORD="${RCON_PASSWORD:-lab-local-only}"
export RCON_PASSWORD

if [ ! -f server.jar ]; then
  echo "Downloading vanilla $MC_VERSION server jar..."
  curl -fsSL https://launchermeta.mojang.com/mc/game/version_manifest_v2.json -o manifest.json
  URL=$(python3 -c 'import json,sys; m=json.load(open("manifest.json")); v=next(v for v in m["versions"] if v["id"]=="1.21.11"); print(v["url"])')
  curl -fsSL "$URL" -o version.json
  JAR_URL=$(python3 -c 'import json; print(json.load(open("version.json"))["downloads"]["server"]["url"])')
  SHA1=$(python3 -c 'import json; print(json.load(open("version.json"))["downloads"]["server"]["sha1"])')
  curl -fsSL "$JAR_URL" -o server.jar
  echo "$SHA1  server.jar" | shasum -a 1 -c -
fi

printf 'eula=true\n' > eula.txt
cat > server.properties <<PROPS
online-mode=false
level-type=minecraft:flat
generator-settings={"layers":[{"block":"minecraft:bedrock","height":1},{"block":"minecraft:dirt","height":2},{"block":"minecraft:grass_block","height":1}]}
level-seed=lab
spawn-protection=0
server-port=25565
max-tick-time=-1
enable-rcon=true
rcon.port=25575
rcon.password=$RCON_PASSWORD
broadcast-rcon-to-ops=false
gamemode=survival
difficulty=normal
allow-nether=false
allow-end=false
PROPS
echo "server ready"

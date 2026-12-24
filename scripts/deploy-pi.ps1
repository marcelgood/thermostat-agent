<#
.SYNOPSIS
  Builds the agent's image for the Raspberry Pi (linux/arm64) on this PC, loads it on the Pi and
  (re)starts the agent there. See "Running on a Raspberry Pi" in the README.

.DESCRIPTION
  1. Builds the image for linux/arm64 into a tar file. It isn't loaded into this PC's Docker, so
     the PC's own thermostat-agent:latest (amd64) stays as it is.
  2. Copies the image and compose.pi.yaml (as compose.yaml) to ~/<RemoteDir> on the Pi over SSH,
     and loads the image there.
  3. If the Pi has .env and config/config.json, runs "docker compose up -d", which replaces the
     running container if the image changed, and removes the previous image.

  Needs SSH access to the Pi (a key, or the password at each prompt) and a Pi user in the
  "docker" group.

.EXAMPLE
  .\scripts\deploy-pi.ps1 -PiHost pi@homebridge.local

.EXAMPLE
  .\scripts\deploy-pi.ps1 -PiHost pi@homebridge.local -NoStart
#>
param(
  # user@host of the Pi, as for ssh.
  [Parameter(Mandatory = $true)] [string] $PiHost,
  # The folder on the Pi, relative to the user's home.
  [string] $RemoteDir = "thermostat-agent",
  # Copy and load the image, but don't start or restart the agent.
  [switch] $NoStart
)

$ErrorActionPreference = "Stop"
$repoRoot = Split-Path -Parent $PSScriptRoot
$image = "thermostat-agent:latest"
$tar = Join-Path $env:TEMP "thermostat-agent-arm64.tar"

# Runs a native command and stops the script if it fails (PowerShell 5.1 doesn't on its own).
function Invoke-Checked([string] $what, [scriptblock] $command) {
  Write-Host "== $what"
  & $command
  if ($LASTEXITCODE -ne 0) { throw "$what failed (exit code $LASTEXITCODE)." }
}

Invoke-Checked "Building $image for linux/arm64" {
  docker buildx build --platform linux/arm64 -t $image --output "type=docker,dest=$tar" $repoRoot
}

Invoke-Checked "Creating ~/$RemoteDir/config on $PiHost" { ssh $PiHost "mkdir -p $RemoteDir/config" }
# The image the Pi has now, to remove once the new one runs. Empty on the first deploy.
$oldId = ssh $PiHost "docker image inspect -f '{{.Id}}' $image 2>/dev/null"
Invoke-Checked "Copying the image and compose.yaml" {
  scp $tar (Join-Path $repoRoot "compose.pi.yaml") "${PiHost}:$RemoteDir/"
}
Remove-Item $tar
Invoke-Checked "Loading the image on the Pi" {
  ssh $PiHost "cd $RemoteDir && mv compose.pi.yaml compose.yaml && docker load -i thermostat-agent-arm64.tar && rm thermostat-agent-arm64.tar"
}

ssh $PiHost "test -f $RemoteDir/.env && test -f $RemoteDir/config/config.json"
if ($LASTEXITCODE -ne 0) {
  Write-Host ""
  Write-Host "The image is on the Pi, but ~/$RemoteDir needs .env and config/config.json before the agent can start."
  Write-Host "Copy them, then set HOMEBRIDGE_URL=http://localhost:8581 in the Pi's .env:"
  Write-Host "  scp .env ${PiHost}:$RemoteDir/.env"
  Write-Host "  scp config/config.json ${PiHost}:$RemoteDir/config/config.json"
  Write-Host "Then run this script again, or 'docker compose up -d' in ~/$RemoteDir on the Pi."
  exit 0
}

if ($NoStart) {
  Write-Host "Not started (-NoStart). On the Pi: cd $RemoteDir; docker compose up -d"
  exit 0
}

Invoke-Checked "Starting the agent" { ssh $PiHost "cd $RemoteDir && docker compose up -d" }
$newId = ssh $PiHost "docker image inspect -f '{{.Id}}' $image"
if ($oldId -and $oldId -ne $newId) {
  Invoke-Checked "Removing the previous image" { ssh $PiHost "docker image rm $oldId" }
}
# Without "dryRun": false in its config, the agent only logs; say so, because nothing else would.
ssh $PiHost "grep -Eq '.dryRun.[[:space:]]*:[[:space:]]*false' $RemoteDir/config/config.json"
if ($LASTEXITCODE -ne 0) {
  Write-Warning "The agent on the Pi is in a dry run: it doesn't set the thermostat. To change that, set `"dryRun`": false in ~/$RemoteDir/config/config.json and run 'docker compose restart' there."
}
Write-Host "Done. Follow the decisions with: ssh $PiHost 'cd $RemoteDir && docker compose logs -f'"

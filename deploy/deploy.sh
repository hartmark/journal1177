# Build the image from this checkout and restart the Quadlet service.
# Usage: bash deploy/deploy.sh
set -eu
cd "$(dirname "$0")/.."
podman build -q -t localhost/journal1177:latest -f Containerfile .
systemctl --user daemon-reload
systemctl --user restart journal1177.service
systemctl --user --no-pager --lines=0 status journal1177.service | head -3

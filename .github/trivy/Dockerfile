# The Trivy scanner image that ci.yml and release.yml run. This file is never
# built: the workflows read the image reference from the FROM line. It is a
# Dockerfile so that Dependabot (docker ecosystem, see dependabot.yml) bumps
# the tag and the digest together. Pinned by digest because a tag can be moved
# to another image. To bump it by hand, take the multi-arch index digest, e.g.
#   curl -s https://hub.docker.com/v2/repositories/aquasec/trivy/tags/<tag> | jq -r .digest
# and check it against ghcr.io/aquasecurity/trivy:<tag>.
FROM aquasec/trivy:0.76.2@sha256:8f6bb947dbc528902e11f2f5be52f7b519f6a39d5d148f41166f2040499768fb

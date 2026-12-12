# The gitleaks image that ci.yml runs. This file is never built: the workflow
# reads the image reference from the FROM line. It is a Dockerfile so that
# Dependabot (docker ecosystem, see dependabot.yml) bumps the tag and the
# digest together. Pinned by digest because a tag can be moved to another
# image. To bump it by hand, take the multi-arch index digest, e.g.
#   curl -s https://hub.docker.com/v2/repositories/zricethezav/gitleaks/tags/<tag> | jq -r .digest
# and check it against ghcr.io/gitleaks/gitleaks:<tag>.
FROM zricethezav/gitleaks:v8.30.1@sha256:c00b6bd0aeb3071cbcb79009cb16a60dd9e0a7c60e2be9ab65d25e6bc8abbb7f

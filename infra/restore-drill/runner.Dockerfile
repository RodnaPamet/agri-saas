# The restore drill's runner: gcloud AND a docker client, in one image, with
# nothing installed at run time (owner ruling 2026-12-22).
#
# The full cloud-sdk image stopped shipping a docker client — measured on
# 595.0.0, whose build history installs google-cloud-cli and kubectl and no
# docker-ce-cli — and both drill scripts need both tools: the dump leg lists
# and copies objects with `gcloud storage`, and both legs `docker run` the
# production Postgres image. So the static docker binary is copied out of the
# official `docker:*-cli` image. Both bases are pinned by digest and moved by
# hand: `.github/dependabot.yml` has no docker ecosystem. The same docker:cli
# digest is the build step image in cloudbuild.yaml — change both together.
FROM docker:29.9.3-cli@sha256:5a7af0dcb0e46c803efe9b45371dd21cb500e5b4453250394ac6f06d49b6e6f1 AS docker-cli

FROM gcr.io/google.com/cloudsdktool/cloud-sdk:595.0.0@sha256:f2276a9305b41f79068662663acb222d9ab0bd8af081059dfccf3e6700b9b868
COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker

# The cloud-sdk build asserts `! command -v python3`: it ships ONLY gcloud's
# bundled interpreter. The drill scripts call `python3` (restore-test-pitr.sh
# parses `pgbackrest info`; write-result.sh builds the result object), so the
# bundled one is put on PATH. A link, not a package: nothing is installed.
RUN ln -s /usr/lib/google-cloud-sdk/platform/bundledpythonunix/bin/python3 /usr/local/bin/python3
